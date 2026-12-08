//! Router, listeners, background tasks and graceful shutdown.

use std::future::Future;
use std::net::SocketAddr;
use std::num::NonZeroU32;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::Context;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use governor::{DefaultKeyedRateLimiter, Quota, RateLimiter};
use metrics_exporter_prometheus::{PrometheusBuilder, PrometheusHandle};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tracing::info;

use crate::config::{Config, Listen};
use crate::drafts::Drafts;
use crate::events::Hub;
use crate::locks::Locks;
use crate::presence::Presence;
use crate::protocol::ByeReason;
use crate::registry::Registry;
use crate::store::Store;
use crate::{revocation, status, ws};

#[derive(Clone)]
pub struct AppState {
    pub cfg: Arc<Config>,
    pub store: Store,
    pub registry: Arc<Registry>,
    pub user_limiter: Arc<DefaultKeyedRateLimiter<u64>>,
    pub presence: Arc<Presence>,
    pub hub: Arc<Hub>,
    pub locks: Arc<Locks>,
    pub drafts: Arc<Drafts>,
    pub metrics: Option<PrometheusHandle>,
    pub draining: Arc<AtomicBool>,
}

/// Pre-initializes Prometheus counters used by alerting rules so `rate()` / `increase()`
/// observe the first increment cleanly from 0 rather than missing an absent series.
fn init_metrics() {
    for result in [
        "ok",
        "draining",
        "origin",
        "unauthorized",
        "unavailable",
        "user_full",
        "instance_full",
    ] {
        metrics::counter!("rt_handshakes_total", "result" => result).increment(0);
    }
    metrics::counter!("rt_events_rejected_total").increment(0);
    for listener in ["events", "presence", "locks", "drafts", "keyspace"] {
        metrics::counter!("rt_pubsub_lagged_total", "listener" => listener).increment(0);
    }
}

/// Latency histogram bucket boundaries (seconds): 0.5 ms to 5 s.
pub const LATENCY_BUCKETS: &[f64] = &[
    0.0005, 0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0,
];

/// Builds a Prometheus recorder with the server's latency histogram buckets.
pub fn prometheus_builder() -> PrometheusBuilder {
    PrometheusBuilder::new()
        .set_buckets(LATENCY_BUCKETS)
        .expect("valid latency buckets")
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/ws", get(ws::handler))
        .route("/health", get(health))
        .route("/readyz", get(readyz))
        .route("/metrics", get(metrics_page))
        .with_state(state)
}

/// Router for the optional `[metrics]` TCP listener: only `/health`, `/readyz` and `/metrics` (not `/ws`).
pub fn metrics_router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/readyz", get(readyz))
        .route("/metrics", get(metrics_page))
        .with_state(state)
}

async fn health(State(app): State<AppState>) -> impl IntoResponse {
    let valkey = matches!(
        tokio::time::timeout(Duration::from_secs(1), app.store.ping()).await,
        Ok(Ok(()))
    );
    let body = serde_json::json!({
        "status": if valkey { "ok" } else { "degraded" },
        "valkey": valkey,
        "connections": app.registry.len(),
        "version": env!("CARGO_PKG_VERSION"),
    });
    let code = if valkey {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (code, Json(body))
}

async fn readyz(State(app): State<AppState>) -> impl IntoResponse {
    if app.draining.load(Ordering::Acquire) {
        let body = serde_json::json!({
            "ready": false,
            "status": "draining",
            "draining": true,
            "connections": app.registry.len(),
        });
        return (StatusCode::SERVICE_UNAVAILABLE, Json(body));
    }
    let valkey = matches!(
        tokio::time::timeout(Duration::from_secs(1), app.store.ping()).await,
        Ok(Ok(()))
    );
    let events_ok = !app.hub.events_listener_failed();
    let ready = valkey && events_ok;
    let body = serde_json::json!({
        "ready": ready,
        "status": if ready { "ok" } else { "degraded" },
        "valkey": valkey,
        "events_listener": events_ok,
        "draining": false,
        "connections": app.registry.len(),
    });
    let code = if ready {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (code, Json(body))
}

async fn metrics_page(State(app): State<AppState>) -> impl IntoResponse {
    match &app.metrics {
        Some(h) => (StatusCode::OK, h.render()),
        None => (StatusCode::NOT_FOUND, String::new()),
    }
}

/// A running server, returned by [`start`].
pub struct Running {
    /// Bound address when listening on TCP (useful with port 0 in tests).
    pub local_addr: Option<SocketAddr>,
    /// Bound address of the optional `[metrics]` HTTP listener (useful with port 0 in tests).
    pub metrics_addr: Option<SocketAddr>,
    pub registry: Arc<Registry>,
    draining: Arc<AtomicBool>,
    stop: watch::Sender<bool>,
    join: JoinHandle<anyhow::Result<()>>,
}

impl Running {
    /// Marks the server as draining without closing the listeners yet: `/readyz` and
    /// new `/ws` upgrades immediately answer `503 Service Unavailable` and `rt_draining`
    /// becomes `1`.
    pub fn begin_drain(&self) {
        self.draining.store(true, Ordering::SeqCst);
        metrics::gauge!("rt_draining").set(1.0);
    }

    /// Whether the server is currently draining.
    pub fn is_draining(&self) -> bool {
        self.draining.load(Ordering::Acquire)
    }

    /// Graceful stop: clients receive `bye{shutdown}`, then the process may exit.
    pub async fn stop(self) -> anyhow::Result<()> {
        self.begin_drain();
        let _ = self.stop.send(true);
        self.join.await.context("server task panicked")?
    }

    /// Runs until `signal` resolves (then stops gracefully) or the server fails.
    pub async fn run_until(self, signal: impl Future<Output = ()>) -> anyhow::Result<()> {
        let Running {
            draining,
            stop,
            mut join,
            ..
        } = self;
        tokio::select! {
            _ = signal => {}
            r = &mut join => return r.context("server task panicked")?,
        }
        draining.store(true, Ordering::SeqCst);
        metrics::gauge!("rt_draining").set(1.0);
        let _ = stop.send(true);
        join.await.context("server task panicked")?
    }
}

pub async fn start(mut cfg: Config, metrics: Option<PrometheusHandle>) -> anyhow::Result<Running> {
    cfg.validate().map_err(anyhow::Error::msg)?;
    for note in cfg.raise_minimums() {
        tracing::warn!("{note}");
    }
    let cfg = Arc::new(cfg);
    let store = Store::connect(&cfg.valkey)
        .await
        .context("connecting to Valkey")?;
    let registry = Registry::new(
        cfg.limits.max_connections,
        cfg.limits.max_connections_per_user,
    );
    let user_quota = Quota::per_second(
        NonZeroU32::new(cfg.limits.user_messages_per_second).unwrap_or(NonZeroU32::MIN),
    )
    .allow_burst(NonZeroU32::new(cfg.limits.user_burst).unwrap_or(NonZeroU32::MIN));
    let hub = Hub::new(Arc::clone(&registry));
    let locks = Locks::new(store.clone(), Arc::clone(&hub), cfg.locks.ttl_secs);
    let drafts = Drafts::new(store.clone(), Arc::clone(&hub), cfg.drafts.ttl_secs);
    let draining = Arc::new(AtomicBool::new(false));
    init_metrics();
    metrics::gauge!("rt_draining").set(0.0);
    let state = AppState {
        cfg: Arc::clone(&cfg),
        store: store.clone(),
        registry: Arc::clone(&registry),
        user_limiter: Arc::new(RateLimiter::keyed(user_quota)),
        presence: Presence::new(store.clone(), Arc::clone(&registry), cfg.presence.ttl_secs),
        hub,
        locks,
        drafts,
        metrics,
        draining: Arc::clone(&draining),
    };
    let (stop_tx, stop_rx) = watch::channel(false);

    // Background tasks.
    tokio::spawn(Arc::clone(&state.presence).heartbeat(
        Duration::from_secs(cfg.presence.heartbeat_secs),
        stop_rx.clone(),
    ));
    tokio::spawn(Arc::clone(&state.presence).listen(Arc::clone(&cfg), stop_rx.clone()));
    tokio::spawn(Arc::clone(&state.hub).listen(Arc::clone(&cfg), store.clone(), stop_rx.clone()));
    tokio::spawn(
        Arc::clone(&state.locks).sweep(Duration::from_secs(cfg.locks.sweep_secs), stop_rx.clone()),
    );
    tokio::spawn(Arc::clone(&state.locks).listen(Arc::clone(&cfg), stop_rx.clone()));
    tokio::spawn(Arc::clone(&state.drafts).listen(Arc::clone(&cfg), stop_rx.clone()));
    let status_join = tokio::spawn(status::announce(
        Arc::clone(&cfg),
        store.clone(),
        Arc::clone(&registry),
        stop_rx.clone(),
    ));
    tokio::spawn(revocation::sweep(
        store.clone(),
        Arc::clone(&registry),
        Duration::from_secs(cfg.revocation.sweep_interval_secs.max(1)),
        stop_rx.clone(),
    ));
    if cfg.revocation.keyspace_events {
        tokio::spawn(revocation::keyspace(
            Arc::clone(&cfg),
            store.clone(),
            Arc::clone(&registry),
            stop_rx.clone(),
        ));
    }
    {
        let limiter = Arc::clone(&state.user_limiter);
        let mut stop = stop_rx.clone();
        tokio::spawn(async move {
            let mut t = tokio::time::interval(Duration::from_secs(60));
            loop {
                tokio::select! {
                    _ = t.tick() => limiter.retain_recent(),
                    _ = stop.changed() => return,
                }
            }
        });
    }

    let metrics_listener = match cfg.metrics.listen {
        Some(addr) => {
            let l = bind_tcp(addr, cfg.limits.listen_backlog)?;
            let local = l.local_addr()?;
            info!(%local, "listening for metrics (tcp)");
            Some((l, local))
        }
        None => None,
    };
    let metrics_addr = metrics_listener.as_ref().map(|(_, a)| *a);
    let (drain_done_tx, drain_done_rx) = watch::channel(false);
    let metrics_join = metrics_listener.map(|(ml, _)| {
        let m_app = metrics_router(state.clone());
        let mut m_stop = drain_done_rx.clone();
        tokio::spawn(async move {
            axum::serve(ml, m_app)
                .with_graceful_shutdown(async move {
                    let _ = m_stop.changed().await;
                })
                .await
                .context("metrics listener")
        })
    });

    let app = router(state);
    let grace = Duration::from_secs(cfg.shutdown.grace_secs);
    let shutdown = {
        let registry = Arc::clone(&registry);
        let draining = Arc::clone(&draining);
        let mut stop = stop_rx.clone();
        async move {
            let _ = stop.changed().await;
            draining.store(true, Ordering::SeqCst);
            metrics::gauge!("rt_draining").set(1.0);
            info!(connections = registry.len(), "shutting down");
            registry.close_all(ByeReason::Shutdown);
            drain(&registry, grace).await;
            let _ = drain_done_tx.send(true);
        }
    };

    let (local_addr, join): (Option<SocketAddr>, JoinHandle<anyhow::Result<()>>) = match &cfg.listen
    {
        Listen::Tcp { addr } => {
            let l = bind_tcp(*addr, cfg.limits.listen_backlog)?;
            let local = l.local_addr()?;
            info!(%local, "listening (tcp)");
            (
                Some(local),
                tokio::spawn(async move {
                    axum::serve(l, app).with_graceful_shutdown(shutdown).await?;
                    if let Some(mj) = metrics_join {
                        mj.await.context("metrics listener task panicked")??;
                    }
                    let _ = tokio::time::timeout(Duration::from_secs(2), status_join).await;
                    Ok(())
                }),
            )
        }
        Listen::Unix { path, mode, group } => {
            let l = bind_unix(path, *mode, group.as_deref(), cfg.limits.listen_backlog)?;
            info!(path = %path.display(), "listening (unix)");
            let path = path.clone();
            (
                None,
                tokio::spawn(async move {
                    axum::serve(l, app).with_graceful_shutdown(shutdown).await?;
                    if let Some(mj) = metrics_join {
                        mj.await.context("metrics listener task panicked")??;
                    }
                    let _ = tokio::time::timeout(Duration::from_secs(2), status_join).await;
                    let _ = std::fs::remove_file(&path);
                    Ok(())
                }),
            )
        }
    };

    Ok(Running {
        local_addr,
        metrics_addr,
        registry,
        draining,
        stop: stop_tx,
        join,
    })
}

fn bind_tcp(addr: SocketAddr, backlog: u32) -> anyhow::Result<tokio::net::TcpListener> {
    let sock = if addr.is_ipv4() {
        tokio::net::TcpSocket::new_v4()?
    } else {
        tokio::net::TcpSocket::new_v6()?
    };
    sock.set_reuseaddr(true)?;
    sock.bind(addr).with_context(|| format!("binding {addr}"))?;
    // Rust's default backlog (128) drops connections in bursts.
    Ok(sock.listen(backlog)?)
}

/// Upgraded WebSockets are not tracked by axum: wait for them explicitly.
async fn drain(registry: &Registry, grace: Duration) {
    let deadline = Instant::now() + grace;
    while !registry.is_empty() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn bind_unix(
    path: &Path,
    mode: u32,
    group: Option<&str>,
    backlog: u32,
) -> anyhow::Result<tokio::net::UnixListener> {
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        anyhow::ensure!(
            meta.file_type().is_socket(),
            "{} exists and is not a socket",
            path.display()
        );
        std::fs::remove_file(path)?;
    }
    // Through socket2 to choose the backlog (std/tokio use 128).
    let sock = socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None)?;
    sock.bind(&socket2::SockAddr::unix(path)?)
        .with_context(|| format!("binding {}", path.display()))?;
    sock.listen(backlog.min(i32::MAX as u32) as i32)?;
    sock.set_nonblocking(true)?;
    let l = tokio::net::UnixListener::from_std(std::os::unix::net::UnixListener::from(sock))?;
    if let Some(g) = group {
        let gid = gid_of(g, &std::fs::read_to_string("/etc/group")?)
            .with_context(|| format!("unknown group {g}"))?;
        std::os::unix::fs::chown(path, None, Some(gid))
            .with_context(|| format!("chgrp {g} on socket"))?;
    }
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))?;
    Ok(l)
}

pub fn gid_of(name: &str, etc_group: &str) -> Option<u32> {
    etc_group.lines().find_map(|l| {
        let mut f = l.split(':');
        (f.next()? == name)
            .then(|| f.nth(1)?.parse().ok())
            .flatten()
    })
}

/// Resolves on SIGINT or SIGTERM.
pub async fn shutdown_signal() {
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .expect("installing SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
    }
}

#[cfg(test)]
mod tests {
    use super::gid_of;

    #[test]
    fn group_lookup() {
        let g = "root:x:0:root\nhttp:x:33:\nvalkey:x:938:http,glpi\n";
        assert_eq!(gid_of("http", g), Some(33));
        assert_eq!(gid_of("valkey", g), Some(938));
        assert_eq!(gid_of("htt", g), None);
    }
}
