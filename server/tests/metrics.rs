//! Prometheus latency histograms and the optional `[metrics]` secondary HTTP listener.

mod common;

use std::sync::OnceLock;

use common::*;
use fred::prelude::*;
use glpi_realtime::config::Listen;
use glpi_realtime::server;
use metrics_exporter_prometheus::PrometheusHandle;
use serde_json::json;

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

#[tokio::test]
async fn latency_histograms_appear_in_metrics_output() {
    let vk = valkey_or_skip!();
    let handle = prometheus_handle();
    let srv = server::start(config(&vk), Some(handle)).await.unwrap();
    let addr = srv.local_addr.unwrap();

    // Handshake + session lookup -> rt_handshake_duration_seconds & rt_valkey_duration_seconds{op="session"}.
    let tok = session(&vk, 7, "Alice").await;
    grant(&vk, &tok, "Ticket:42", &[("read", "1")]).await;
    let mut ws = connect(addr, Some(ORIGIN), Some(&tok)).await.unwrap();
    assert_eq!(recv(&mut ws).await["t"], "hello");

    // Subscribe to a room -> Valkey grant + presence ops.
    send(
        &mut ws,
        json!({"v": 1, "t": "sub", "id": 1, "room": "Ticket:42"}),
    )
    .await;
    assert_eq!(recv(&mut ws).await["t"], "subscribed");

    // Publish an item event batch -> rt_event_fanout_duration_seconds.
    // The server subscribes to rt:ev asynchronously at startup: wait until it listens.
    let batch = json!({
        "room": "Ticket:42",
        "by": {"id": 9, "name": "Bob"},
        "events": [{"kind": "item.update", "fields": ["status"]}]
    });
    let mut published = false;
    for _ in 0..100 {
        let n: i64 = vk.client.publish("rt:ev", batch.to_string()).await.unwrap();
        if n > 0 {
            published = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(published, "nobody listens on rt:ev");
    let ev = recv(&mut ws).await;
    assert_eq!(ev["t"], "event");
    assert_eq!(ev["kind"], "item.update");

    // Scrape /metrics and verify all three histograms and their configured buckets appear.
    let (code, body) = http_get(addr, "/metrics").await;
    assert_eq!(code, 200);
    assert!(
        body.contains("rt_handshake_duration_seconds_bucket{le=\"0.0005\"}"),
        "missing handshake histogram bucket:\n{body}"
    );
    assert!(
        body.contains("rt_handshake_duration_seconds_count "),
        "missing handshake histogram count:\n{body}"
    );
    for op in ["session", "grant", "presence"] {
        let needle = format!("rt_valkey_duration_seconds_bucket{{op=\"{op}\",le=\"0.0005\"}}");
        assert!(
            body.contains(&needle),
            "missing valkey histogram for op={op}:\n{body}"
        );
    }
    assert!(
        body.contains("rt_event_fanout_duration_seconds_bucket{le=\"0.0005\"}"),
        "missing event fanout histogram bucket:\n{body}"
    );
    assert!(
        body.contains("rt_event_fanout_duration_seconds_count "),
        "missing event fanout histogram count:\n{body}"
    );

    drop(ws);
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn metrics_listener_serves_metrics_and_health_and_rejects_ws() {
    let vk = valkey_or_skip!();
    let handle = prometheus_handle();
    let dir = tempfile::Builder::new()
        .prefix("rtm")
        .tempdir_in("/tmp")
        .unwrap();
    let sock = dir.path().join("rt.sock");

    let mut cfg = config(&vk);
    cfg.listen = Listen::Unix {
        path: sock,
        mode: 0o660,
        group: None,
    };
    cfg.metrics.listen = Some("127.0.0.1:0".parse().unwrap());

    let srv = server::start(cfg, Some(handle)).await.unwrap();
    assert!(srv.local_addr.is_none());
    let m_addr = srv.metrics_addr.expect("metrics listener bound");

    // /health returns 200 JSON.
    let (code, body) = http_get(m_addr, "/health").await;
    assert_eq!(code, 200);
    let v: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v["status"], "ok");

    // /metrics returns 200 Prometheus exposition.
    let (code, body) = http_get(m_addr, "/metrics").await;
    assert_eq!(code, 200);
    assert!(
        body.contains("rt_valkey_duration_seconds_bucket{op=\"ping\""),
        "expected ping latency recorded by /health:\n{body}"
    );

    // /ws is NOT exposed on the metrics listener (returns 404).
    let (code, _) = http_get(m_addr, "/ws").await;
    assert_eq!(code, 404);

    // Clean shutdown closes the metrics listener too.
    srv.stop().await.unwrap();
    assert!(
        tokio::net::TcpStream::connect(m_addr).await.is_err(),
        "metrics listener must stop on server shutdown"
    );
}
