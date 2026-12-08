//! Graceful shutdown drain and `/readyz` readiness probe.

mod common;

use std::sync::OnceLock;
use std::time::{Duration, Instant};

use common::*;
use futures_util::StreamExt;
use glpi_realtime::server;
use metrics_exporter_prometheus::PrometheusHandle;
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

macro_rules! valkey_or_skip {
    () => {
        match valkey().await {
            Some(v) => v,
            None => {
                eprintln!("valkey-server not found: test skipped");
                return;
            }
        }
    };
}

fn prometheus_handle() -> PrometheusHandle {
    static HANDLE: OnceLock<PrometheusHandle> = OnceLock::new();
    HANDLE
        .get_or_init(|| server::prometheus_builder().install_recorder().unwrap())
        .clone()
}

/// Serialize tests in this binary so global Prometheus gauge `rt_draining` is never
/// mutated concurrently by another test.
async fn serial() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(())).lock().await
}

#[tokio::test]
async fn readyz_returns_200_when_ready_and_503_when_valkey_down() {
    let _g = serial().await;
    let mut vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;

    let (code, body) = http_get(addr, "/readyz").await;
    assert_eq!(code, 200, "/readyz must be 200 when ready: {body}");
    let v: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v["ready"], true);
    assert_eq!(v["status"], "ok");
    assert_eq!(v["valkey"], true);
    assert_eq!(v["draining"], false);

    vk.stop();
    let (code, body) = http_get(addr, "/readyz").await;
    assert_eq!(code, 503, "/readyz must be 503 when Valkey is down: {body}");
    let v: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v["ready"], false);
    assert_eq!(v["status"], "degraded");
    assert_eq!(v["valkey"], false);
    assert_eq!(v["draining"], false);

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn draining_rejects_readyz_and_ws_and_exposes_metric() {
    let _g = serial().await;
    let vk = valkey_or_skip!();
    let handle = prometheus_handle();
    let mut cfg = config(&vk);
    cfg.metrics.listen = Some("127.0.0.1:0".parse().unwrap());

    let srv = server::start(cfg, Some(handle)).await.unwrap();
    let addr = srv.local_addr.unwrap();
    let m_addr = srv.metrics_addr.expect("metrics listener bound");

    // Ready before drain: /readyz 200 on both listeners, rt_draining 0.
    let (code, body) = http_get(addr, "/readyz").await;
    assert_eq!(code, 200, "{body}");
    let (code, body) = http_get(m_addr, "/readyz").await;
    assert_eq!(code, 200, "{body}");
    let (code, metrics_before) = http_get(m_addr, "/metrics").await;
    assert_eq!(code, 200);
    assert!(
        metrics_before.contains("rt_draining 0"),
        "expected rt_draining 0 before drain:\n{metrics_before}"
    );
    assert!(!srv.is_draining());

    // Enter draining state: /readyz returns 503 on both listeners, new /ws returns 503.
    srv.begin_drain();
    assert!(srv.is_draining());

    for target in [addr, m_addr] {
        let (code, body) = http_get(target, "/readyz").await;
        assert_eq!(code, 503, "/readyz must be 503 while draining: {body}");
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["ready"], false);
        assert_eq!(v["status"], "draining");
        assert_eq!(v["draining"], true);
    }

    let tok = session(&vk, 51, "Draining").await;
    let ws_err = connect(addr, Some(ORIGIN), Some(&tok))
        .await
        .expect_err("new /ws upgrade must be rejected while draining");
    assert_eq!(http_status(&ws_err), Some(503));

    let (code, metrics_after) = http_get(m_addr, "/metrics").await;
    assert_eq!(code, 200);
    assert!(
        metrics_after.contains("rt_draining 1"),
        "expected rt_draining 1 while draining:\n{metrics_after}"
    );
    assert!(
        metrics_after.contains("rt_handshakes_total{result=\"draining\"}"),
        "expected draining handshake rejection counter:\n{metrics_after}"
    );

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn shutdown_sends_bye_and_close_frame_while_readyz_and_ws_return_503() {
    let _g = serial().await;
    let vk = valkey_or_skip!();
    let handle = prometheus_handle();
    let mut cfg = config(&vk);
    cfg.shutdown.grace_secs = 5;

    let srv = server::start(cfg, Some(handle)).await.unwrap();
    let addr = srv.local_addr.unwrap();

    // Connect an active WebSocket client.
    let tok = session(&vk, 52, "Active").await;
    let mut ws = connect(addr, Some(ORIGIN), Some(&tok)).await.unwrap();
    assert_eq!(recv(&mut ws).await["t"], "hello");

    // Hold an extra registry slot so the drain window stays open long enough for us to
    // probe /readyz, /ws and /metrics deterministically during shutdown.
    let held = srv.registry.register(99, "held-session").unwrap();

    let stopping = tokio::spawn(srv.stop());

    // Active WebSocket client receives bye{shutdown} followed by a clean Close frame (1012).
    let bye = recv(&mut ws).await;
    assert_eq!(bye["t"], "bye");
    assert_eq!(bye["reason"], "shutdown");

    let close_frame = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Close(f))) => return f,
                Some(Ok(_)) => continue,
                _ => return None,
            }
        }
    })
    .await
    .unwrap()
    .expect("expected WebSocket Close frame");
    assert_eq!(close_frame.code, CloseCode::Restart);
    assert_eq!(close_frame.reason, "shutdown");

    // While the drain window is still active, /readyz and /ws return 503 and /metrics shows rt_draining 1.
    let (code, body) = http_get(addr, "/readyz").await;
    assert_eq!(code, 503, "/readyz during drain: {body}");
    let v: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v["ready"], false);
    assert_eq!(v["status"], "draining");

    let tok2 = session(&vk, 53, "Late").await;
    let ws_err = connect(addr, Some(ORIGIN), Some(&tok2))
        .await
        .expect_err("new /ws upgrade during drain must return 503");
    assert_eq!(http_status(&ws_err), Some(503));

    let (code, body) = http_get(addr, "/metrics").await;
    assert_eq!(code, 200);
    assert!(
        body.contains("rt_draining 1"),
        "expected rt_draining 1 during drain:\n{body}"
    );

    // Releasing the last registration lets the server exit immediately (well before grace_secs).
    let t0 = Instant::now();
    drop(held);
    drop(ws);
    tokio::time::timeout(Duration::from_secs(2), stopping)
        .await
        .expect("server did not finish promptly after drain completed")
        .unwrap()
        .unwrap();
    assert!(
        t0.elapsed() < Duration::from_secs(2),
        "expected immediate exit after last connection closed, took {:?}",
        t0.elapsed()
    );
}

#[tokio::test]
async fn shutdown_respects_bounded_drain_window() {
    let _g = serial().await;
    let vk = valkey_or_skip!();
    let mut cfg = config(&vk);
    cfg.shutdown.grace_secs = 1;

    let (srv, _addr) = start(cfg).await;
    let _held = srv.registry.register(100, "stuck-client").unwrap();

    let t0 = Instant::now();
    tokio::time::timeout(Duration::from_secs(4), srv.stop())
        .await
        .expect("shutdown hung past grace_secs")
        .unwrap();
    assert!(
        t0.elapsed() >= Duration::from_millis(900),
        "expected shutdown to wait for grace_secs, exited in {:?}",
        t0.elapsed()
    );
}

#[tokio::test]
async fn startup_preinitializes_prometheus_alert_counters() {
    let _g = serial().await;
    let vk = valkey_or_skip!();
    let handle = prometheus_handle();
    let mut cfg = config(&vk);
    cfg.metrics.listen = Some("127.0.0.1:0".parse().unwrap());

    let srv = server::start(cfg, Some(handle)).await.unwrap();
    let m_addr = srv.metrics_addr.expect("metrics listener bound");
    let (code, body) = http_get(m_addr, "/metrics").await;
    assert_eq!(code, 200);
    for expected in [
        "rt_handshakes_total{result=\"ok\"}",
        "rt_handshakes_total{result=\"draining\"}",
        "rt_handshakes_total{result=\"origin\"}",
        "rt_handshakes_total{result=\"unauthorized\"}",
        "rt_handshakes_total{result=\"unavailable\"}",
        "rt_handshakes_total{result=\"user_full\"}",
        "rt_handshakes_total{result=\"instance_full\"}",
        "rt_events_rejected_total",
        "rt_pubsub_lagged_total{listener=\"events\"}",
        "rt_pubsub_lagged_total{listener=\"presence\"}",
        "rt_pubsub_lagged_total{listener=\"locks\"}",
        "rt_pubsub_lagged_total{listener=\"drafts\"}",
        "rt_pubsub_lagged_total{listener=\"keyspace\"}",
    ] {
        assert!(
            body.contains(expected),
            "expected pre-initialized counter {expected} in /metrics:\n{body}"
        );
    }
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn shutdown_delivers_bye_immediately_even_when_valkey_is_down() {
    let _g = serial().await;
    let mut vk = valkey_or_skip!();
    let mut cfg = config(&vk);
    cfg.shutdown.grace_secs = 2;
    let (srv, addr) = start(cfg).await;

    let tok = session(&vk, 60, "Alice").await;
    grant(&vk, &tok, "Ticket:88", &[("read", "1"), ("update", "1")]).await;
    let mut ws = connect(addr, Some(ORIGIN), Some(&tok)).await.unwrap();
    assert_eq!(recv(&mut ws).await["t"], "hello");
    send(
        &mut ws,
        serde_json::json!({"v":1,"t":"sub","room":"Ticket:88"}),
    )
    .await;
    assert_eq!(recv(&mut ws).await["t"], "subscribed");
    let _ = recv_matching(&mut ws, Duration::from_secs(2), |m| m["t"] == "presence").await;
    send(
        &mut ws,
        serde_json::json!({"v":1,"t":"lock","room":"Ticket:88","scope":"fields"}),
    )
    .await;
    let _ = recv_matching(&mut ws, Duration::from_secs(2), |m| m["t"] == "lock").await;

    // Kill Valkey, then shut down the server: the client must still receive bye{shutdown}
    // right away without waiting for Valkey cleanup timeouts.
    vk.stop();
    let t0 = Instant::now();
    let stopping = tokio::spawn(srv.stop());
    let bye = recv_matching(&mut ws, Duration::from_millis(800), |m| m["t"] == "bye")
        .await
        .expect("client must receive bye{shutdown} promptly even when Valkey is down");
    assert_eq!(bye["reason"], "shutdown");
    assert!(
        t0.elapsed() < Duration::from_millis(800),
        "bye took too long while Valkey was down: {:?}",
        t0.elapsed()
    );
    drop(ws);
    let _ = stopping.await;
}

#[tokio::test]
async fn readyz_returns_503_when_events_channel_acl_is_denied() {
    let _g = serial().await;
    let vk = valkey_or_skip!();
    use fred::prelude::*;

    // Create a Valkey ACL user that can PING/SELECT/read, but CANNOT subscribe to `rt:ev`.
    let _: String = vk
        .client
        .custom(
            fred::cmd!("ACL"),
            vec![
                "SETUSER",
                "rt-noev",
                "on",
                ">noev-secret",
                "resetkeys",
                "resetchannels",
                "&rt:pc",
                "&rt:lc",
                "&rt:dc",
                "+ping",
                "+select",
                "+subscribe",
                "+unsubscribe",
                "+set",
                "+del",
                "+hgetall",
                "+hget",
                "+hset",
                "+hdel",
                "+hexpire",
                "+publish",
                "+exists",
                "+eval",
                "+evalsha",
                "+script|load",
                "+info",
                "~rt:*",
            ],
        )
        .await
        .unwrap();

    let mut cfg = config(&vk);
    cfg.valkey.username = Some("rt-noev".into());
    cfg.valkey.password = Some("noev-secret".into());
    cfg.revocation.keyspace_events = false;
    let (srv, addr) = start(cfg).await;

    // Poll /readyz until the background events listener hits NOPERM (verified via RESP2 PING).
    let mut degraded = false;
    for _ in 0..50 {
        let (code, body) = http_get(addr, "/readyz").await;
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        if code == 503 && v["events_listener"] == false && v["ready"] == false {
            degraded = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        degraded,
        "/readyz must return 503 with events_listener=false when ACL denies rt:ev"
    );

    srv.stop().await.unwrap();
}
