//! Closes connections whose GLPI session token disappeared from Valkey
//! (logout, expiry, explicit revocation by the plugin).

use std::sync::Arc;
use std::time::Duration;

use fred::prelude::*;
use tokio::sync::watch;
use tracing::{debug, info, warn};

use crate::config::Config;
use crate::protocol::ByeReason;
use crate::registry::Registry;
use crate::store::Store;

fn revoke(registry: &Registry, hash: &str) {
    let n = registry.close_session(hash, ByeReason::Revoked);
    if n > 0 {
        metrics::counter!("rt_revocations_total").increment(n as u64);
        debug!(connections = n, "session revoked");
    }
}

/// Periodic safety net: works whatever the Valkey configuration.
pub async fn sweep(
    store: Store,
    registry: Arc<Registry>,
    every: Duration,
    mut stop: watch::Receiver<bool>,
) {
    let mut tick = tokio::time::interval(every);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = tick.tick() => {}
            _ = stop.changed() => return,
        }
        let sessions = registry.sessions();
        if sessions.is_empty() {
            continue;
        }
        match store.sessions_alive(&sessions).await {
            Ok(alive) => {
                for (hash, ok) in sessions.iter().zip(alive) {
                    if !ok {
                        revoke(&registry, hash);
                    }
                }
            }
            // Valkey unreachable: keep connections, retry next tick.
            Err(e) => warn!(error = %e, "revocation sweep failed"),
        }
    }
}

/// Instant revocation through keyspace notifications (`notify-keyspace-events Kgx`).
/// Retries transient subscription or channel closures; exits permanently only on shutdown
/// or an explicit Valkey ACL `NOPERM` rejection.
pub async fn keyspace(
    cfg: Arc<Config>,
    store: Store,
    registry: Arc<Registry>,
    mut stop: watch::Receiver<bool>,
) {
    let key_prefix = store.session_key("");
    let pattern = format!("__keyspace@{}__:{key_prefix}*", cfg.valkey.db);
    let mut retry_delay = Duration::from_millis(250);
    loop {
        let Some(sub) = crate::store::subscriber(&cfg.valkey, "keyspace", &mut stop).await else {
            return;
        };
        // fred routes `__keyspace@...` messages to a dedicated channel, not to `message_rx`.
        let mut rx = sub.keyspace_event_rx();
        let mut reconnect = sub.reconnect_rx();
        let subscribed = match sub.psubscribe(pattern.clone()).await {
            Ok(()) => crate::store::verify_subscribed(&sub).await,
            Err(e) => Err(e),
        };
        match subscribed {
            Ok(()) => {}
            Err(e) if crate::store::is_noperm(&e) => {
                warn!(error = %e, "keyspace subscriber permanently disabled by Valkey ACL");
                let _ = sub.quit().await;
                return;
            }
            Err(e) => {
                warn!(error = %e, retry_in_ms = retry_delay.as_millis() as u64, "keyspace psubscribe failed, retrying");
                let _ = sub.quit().await;
                tokio::select! {
                    _ = stop.changed() => return,
                    _ = tokio::time::sleep(retry_delay) => {}
                }
                retry_delay = (retry_delay * 2).min(Duration::from_secs(5));
                continue;
            }
        }
        let connected_at = std::time::Instant::now();
        info!("listening to keyspace notifications for session revocation");
        let mut closed = false;
        loop {
            tokio::select! {
                _ = stop.changed() => break,
                r = reconnect.recv() => match r {
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let resub = match sub.psubscribe(pattern.clone()).await {
                            Ok(()) => crate::store::verify_subscribed(&sub).await,
                            Err(e) => Err(e),
                        };
                        if let Err(e) = resub {
                            warn!(error = %e, "keyspace psubscribe failed after reconnect, reopening");
                            closed = true;
                            break;
                        }
                        metrics::counter!("rt_pubsub_reconnects_total", "listener" => "keyspace")
                            .increment(1);
                        info!("keyspace subscriber reconnected");
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        closed = true;
                        break;
                    }
                },
                ev = rx.recv() => {
                    let ev = match ev {
                        Ok(ev) => ev,
                        // Revocations missed here are caught by the periodic sweep.
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                            metrics::counter!("rt_pubsub_lagged_total", "listener" => "keyspace").increment(n);
                            warn!(lost = n, "keyspace listener lagged behind: the sweep will catch up");
                            continue;
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                            closed = true;
                            break;
                        }
                    };
                    if ev.db == cfg.valkey.db
                        && matches!(ev.operation.as_str(), "del" | "expired" | "unlink" | "evicted")
                        && let Some(hash) = ev.key.as_str().and_then(|k| k.strip_prefix(key_prefix.as_str()))
                    {
                        revoke(&registry, hash);
                    }
                }
            }
        }
        let _ = sub.quit().await;
        if !closed || *stop.borrow() {
            return;
        }
        if connected_at.elapsed() >= Duration::from_secs(5) {
            retry_delay = Duration::from_millis(250);
        }
        warn!(
            retry_in_ms = retry_delay.as_millis() as u64,
            "keyspace listener closed, reconnecting"
        );
        tokio::select! {
            _ = stop.changed() => return,
            _ = tokio::time::sleep(retry_delay) => {}
        }
        retry_delay = (retry_delay * 2).min(Duration::from_secs(5));
    }
}
