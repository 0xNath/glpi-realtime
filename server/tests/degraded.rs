//! What the server does when something around it is missing or refused: Valkey down
//! (health, revocation sweep), keyspace notifications not configured or not allowed by
//! the ACL, metrics not enabled, an `anon` identity published by someone else than the
//! plugin.

mod common;

use common::*;
use fred::prelude::*;
use serde_json::json;
use std::time::Duration;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

macro_rules! valkey_or_skip {
    () => {
        match valkey().await {
            Some(v) => v,
            None => return eprintln!("valkey-server not found: test skipped"),
        }
    };
}

/// This instance's status, as the plugin's configuration page reads it.
async fn published_status(vk: &Valkey) -> serde_json::Value {
    for _ in 0..100 {
        let keys: Vec<String> = vk
            .client
            .custom(fred::cmd!("KEYS"), vec!["rt:srv:*"])
            .await
            .unwrap_or_default();
        if let Some(k) = keys.first() {
            let raw: Option<String> = vk.client.get(k).await.unwrap();
            return serde_json::from_str(&raw.unwrap()).unwrap();
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("no status published");
}

#[tokio::test]
async fn health_says_degraded_while_valkey_is_down() {
    let mut vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let (code, _) = http_get(addr, "/health").await;
    assert_eq!(code, 200);

    vk.stop();
    let (code, body) = http_get(addr, "/health").await;
    assert_eq!(code, 503, "a load balancer must see the outage: {body}");
    let v: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(
        (v["status"].as_str(), v["valkey"].as_bool()),
        (Some("degraded"), Some(false))
    );

    // Metrics are only served when enabled (`--metrics`): nothing to scrape otherwise.
    let (code, body) = http_get(addr, "/metrics").await;
    assert_eq!((code, body.as_str()), (404, ""));
    srv.stop().await.unwrap();
}

/// The sweep cannot tell whether a session still exists while Valkey is unreachable: it
/// keeps the connections (closing them all would log every user out of real time) and
/// checks again at the next tick.
#[tokio::test]
async fn sweep_keeps_connections_while_valkey_is_unreachable() {
    let mut vk = valkey_or_skip!();
    let mut cfg = config(&vk);
    cfg.revocation.sweep_interval_secs = 1;
    let (srv, addr) = start(cfg).await;
    let tok = session(&vk, 4, "u").await;
    let mut ws = connect(addr, Some(ORIGIN), Some(&tok)).await.unwrap();
    assert_eq!(recv(&mut ws).await["t"], "hello");

    vk.stop();
    // Several sweeps fail meanwhile.
    let bye = recv_matching(&mut ws, Duration::from_millis(3500), |m| m["t"] == "bye").await;
    assert!(bye.is_none(), "closed during the outage: {bye:?}");
    send(&mut ws, json!({"v":1,"t":"ping"})).await;
    assert_eq!(recv(&mut ws).await["t"], "pong", "still connected");
    srv.stop().await.unwrap();
}

/// An ACL that refuses the keyspace channel and CONFIG: instant revocation is off, the
/// sweep still revokes, and the status says the keyspace configuration is unknown.
#[tokio::test]
async fn keyspace_refused_by_the_acl_falls_back_to_the_sweep() {
    let Some(vk) = valkey_with(
        &[
            "--user", "default", "off", "--user", "glpi-rt", "on", ">s3cret", "~rt:*",
            // Its own channels only: no `&__keyspace@*__:rt:*`.
            "&rt:*", "+@all", "-config",
        ],
        Some(("glpi-rt", "s3cret")),
    )
    .await
    else {
        return eprintln!("valkey-server not found: test skipped");
    };
    let mut cfg = config(&vk);
    cfg.valkey.username = Some("glpi-rt".into());
    cfg.valkey.password = Some("s3cret".into());
    cfg.revocation.keyspace_events = true;
    cfg.revocation.sweep_interval_secs = 1;
    let (srv, addr) = start(cfg).await;
    let tok = session(&vk, 6, "u").await;
    let mut ws = connect(addr, Some(ORIGIN), Some(&tok)).await.unwrap();
    assert_eq!(recv(&mut ws).await["t"], "hello");

    let s = published_status(&vk).await;
    assert_eq!(s["keyspace_events"], true);
    assert_eq!(s["keyspace_config"], "unknown", "CONFIG GET refused");

    let _: i64 = vk
        .client
        .del(format!("rt:s:{}", glpi_realtime::auth::token_hash(&tok)))
        .await
        .unwrap();
    let bye = recv_within(&mut ws, Duration::from_secs(4))
        .await
        .expect("revoked by the sweep");
    assert_eq!(bye["reason"], "revoked");
    assert_eq!(close_code(&mut ws).await, Some(CloseCode::from(4001)));
    srv.stop().await.unwrap();
}

/// Valkey without the notifications instant revocation needs: the status tells the
/// plugin, which shows it on its configuration page.
#[tokio::test]
async fn status_reports_missing_keyspace_notifications() {
    let Some(vk) = valkey_with(&["--notify-keyspace-events", "E$"], None).await else {
        return eprintln!("valkey-server not found: test skipped");
    };
    let mut cfg = config(&vk);
    cfg.revocation.keyspace_events = true;
    let (srv, _) = start(cfg).await;
    let s = published_status(&vk).await;
    let flags = s["keyspace_config"].as_str().unwrap();
    assert!(flags.starts_with("missing ("), "{flags}");
    assert!(!flags.contains('K'), "{flags}");
    srv.stop().await.unwrap();
}

/// `by.anon` in a published batch is re-validated: a self-service user never gets a
/// picture URL pointing elsewhere, whoever wrote the batch.
#[tokio::test]
async fn anonymized_author_from_a_batch_is_sanitized() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let requester = session(&vk, 41, "Rita").await;
    let _: () = vk
        .client
        .hset(
            format!("rt:s:{}", glpi_realtime::auth::token_hash(&requester)),
            ("anon_view", "1"),
        )
        .await
        .unwrap();
    grant(&vk, &requester, "Ticket:30", &[("read", "1")]).await;
    let mut ws = connect(addr, Some(ORIGIN), Some(&requester)).await.unwrap();
    recv(&mut ws).await; // hello
    send(&mut ws, json!({"v":1,"t":"sub","room":"Ticket:30"})).await;
    assert_eq!(recv(&mut ws).await["t"], "subscribed");

    let batch = json!({"room":"Ticket:30","by":{"id":40,"name":"Alice Martin","anon":{
        "name":"Helpdesk user",
        "avatar":{"picture":"https://evil.example/track.png","initials":"HE","color":"#667382","fg":"#ffffff"}}},
        "events":[{"kind":"item.update","fields":["status"]}]});
    let mut listened = false;
    for _ in 0..100 {
        let n: i64 = vk.client.publish("rt:ev", batch.to_string()).await.unwrap();
        if n > 0 {
            listened = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(listened, "nobody listens on rt:ev");
    let e = recv_matching(&mut ws, Duration::from_secs(3), |m| m["t"] == "event")
        .await
        .expect("event");
    assert_eq!(e["by"]["name"], "Helpdesk user");
    assert_eq!(e["by"]["avatar"]["initials"], "HE");
    assert_eq!(e["by"]["avatar"]["picture"], "", "{e}");
    assert!(
        !e.to_string().contains("evil") && !e.to_string().contains("Alice"),
        "{e}"
    );
    srv.stop().await.unwrap();
}
