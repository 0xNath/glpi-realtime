//! Messages on Valkey pub/sub are fire-and-forget: those published while a listener is
//! reconnecting, or while it lags behind a burst, are gone. The server must not lose them
//! silently: it re-reads what it can from Valkey (locks, presence, drafts) and tells the
//! browsers to `resync` what it cannot (item events, list changes, notifications).

mod common;

use std::time::Duration;

use common::*;
use fred::prelude::*;
use serde_json::{Value, json};

macro_rules! valkey_or_skip {
    () => {
        match valkey().await {
            Some(v) => v,
            None => return eprintln!("valkey-server not found: test skipped"),
        }
    };
}

async fn joined(vk: &Valkey, addr: std::net::SocketAddr, uid: u64, room: &str) -> Ws {
    let tok = session(vk, uid, "Alice").await;
    grant(
        vk,
        &tok,
        room,
        &[("read", "1"), ("update", "1"), ("see_public_followup", "1")],
    )
    .await;
    let mut ws = connect(addr, Some(ORIGIN), Some(&tok)).await.unwrap();
    recv(&mut ws).await; // hello
    send(&mut ws, json!({"v":1,"t":"sub","room":room})).await;
    assert_eq!(recv(&mut ws).await["t"], "subscribed");
    ws
}

fn followup(room: &str, id: u64) -> Value {
    json!({"room":room,"by":{"id":11,"name":"Bob"},"events":[{"kind":"followup.add",
        "item":{"type":"ITILFollowup","id":id},"vis":{"right":"followup","private":false,"uids":[11]}}]})
}

/// Waits until the server's events listener is subscribed.
async fn listening(vk: &Valkey) {
    for _ in 0..300 {
        let v: Vec<fred::types::Value> = vk
            .client
            .custom(fred::cmd!("PUBSUB"), vec!["NUMSUB", "rt:ev"])
            .await
            .unwrap();
        if v.get(1).and_then(|n| n.as_i64()).is_some_and(|n| n > 0) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("nobody listens on rt:ev");
}

#[tokio::test]
async fn a_subscriber_reconnection_tells_clients_to_resync() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let mut ws = joined(&vk, addr, 10, "Ticket:5").await;
    listening(&vk).await;

    // Valkey cuts the server's connections. Whatever GLPI publishes until the listener
    // has subscribed again is lost: the browser must be told its page may be stale.
    assert!(vk.drop_clients().await > 0);
    let _: i64 = vk
        .client
        .publish("rt:ev", followup("Ticket:5", 1).to_string())
        .await
        .unwrap();
    let m = recv_matching(&mut ws, Duration::from_secs(10), |m| m["t"] == "resync")
        .await
        .expect("a resync after the subscriber reconnected");
    assert_eq!(m["v"], 1);

    // And events flow again afterwards.
    listening(&vk).await;
    let _: i64 = vk
        .client
        .publish("rt:ev", followup("Ticket:5", 2).to_string())
        .await
        .unwrap();
    let e = recv_matching(&mut ws, Duration::from_secs(5), |m| {
        m["t"] == "event" && m["item"]["id"] == 2
    })
    .await;
    assert!(e.is_some(), "events after the resync");
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn a_burst_the_listener_cannot_keep_up_with_is_not_lost_silently() {
    let vk = valkey_or_skip!();
    let mut cfg = config(&vk);
    cfg.valkey.pubsub_buffer = 16; // overflows for sure (the default is 4096)
    let (srv, addr) = start(cfg).await;
    let mut ws = joined(&vk, addr, 10, "Ticket:5").await;
    listening(&vk).await;

    // One event for our item, then a burst for another item, all at once (a mass update
    // in GLPI, a mail collector run): the listener's buffer overflows.
    let pipe = vk.client.pipeline();
    let _: () = pipe
        .publish("rt:ev", followup("Ticket:5", 1).to_string())
        .await
        .unwrap();
    for i in 0..20_000u64 {
        let _: () = pipe
            .publish("rt:ev", followup("Ticket:6", i + 1).to_string())
            .await
            .unwrap();
    }
    let _: Vec<i64> = pipe.all().await.unwrap();

    // Either the event arrived, or the browser is told it missed something.
    let m = recv_matching(&mut ws, Duration::from_secs(10), |m| {
        m["t"] == "resync" || (m["t"] == "event" && m["room"] == "Ticket:5")
    })
    .await
    .expect("the event, or a resync: never nothing");
    eprintln!("received: {}", m["t"]);
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn a_lock_taken_while_the_subscriber_was_away_is_pushed_after_it_reconnects() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let mut ws = joined(&vk, addr, 10, "Ticket:5").await;
    let first = recv_lock(&mut ws, "Ticket:5").await;
    assert!(first["holder"].is_null());
    listening(&vk).await;

    // Another instance took the lock; its announcement on `rt:lc` never arrived here.
    let holder =
        json!({"conn":"00000000-0000-0000-0000-000000000001","id":12,"name":"Carol","since":1});
    let _: () = vk
        .client
        .set("rt:l:Ticket:5", holder.to_string(), None, None, false)
        .await
        .unwrap();
    assert!(vk.drop_clients().await > 0);

    // Once the listener is back, the server re-reads the locks of its rooms.
    let m = recv_matching(&mut ws, Duration::from_secs(10), |m| {
        m["t"] == "lock" && m["room"] == "Ticket:5" && m["scope"] == "fields"
    })
    .await
    .expect("the current lock after the reconnection");
    assert_eq!(m["holder"]["id"], 12, "{m}");
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn a_regrant_missed_while_the_subscriber_was_away_is_applied_after_it_reconnects() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let tok = session(&vk, 10, "Alice").await;
    grant(&vk, &tok, "Ticket:5", &[("read", "1")]).await;
    let mut ws = connect(addr, Some(ORIGIN), Some(&tok)).await.unwrap();
    recv(&mut ws).await; // hello
    send(&mut ws, json!({"v":1,"t":"sub","room":"Ticket:5"})).await;
    assert_eq!(recv(&mut ws).await["t"], "subscribed");
    listening(&vk).await;

    // GLPI deleted the grants on the item (rights changed); its `regrant` was lost.
    let key = format!("rt:g:{}:Ticket:5", glpi_realtime::auth::token_hash(&tok));
    let _: i64 = vk.client.del(key).await.unwrap();
    assert!(vk.drop_clients().await > 0);

    let m = recv_matching(&mut ws, Duration::from_secs(10), |m| m["t"] == "regrant")
        .await
        .expect("a regrant once the grants were read again");
    assert_eq!(m["room"], "Ticket:5");
    srv.stop().await.unwrap();
}

/// Valkey restarted without persistence: the session is gone with the grants. The tab
/// must be told its session ended (4001, then GLPI issues a new token), not to ask GLPI
/// for a grant with a token Valkey no longer knows (the room would be refused, then
/// given up by the client).
#[tokio::test]
async fn a_lost_session_is_revoked_not_regranted() {
    let mut vk = valkey_or_skip!();
    let mut cfg = config(&vk);
    cfg.revocation.sweep_interval_secs = 1;
    let (srv, addr) = start(cfg).await;
    let tok = session(&vk, 10, "Alice").await;
    grant(&vk, &tok, "Ticket:5", &[("read", "1")]).await;
    let mut ws = connect(addr, Some(ORIGIN), Some(&tok)).await.unwrap();
    recv(&mut ws).await; // hello
    send(&mut ws, json!({"v":1,"t":"sub","room":"Ticket:5"})).await;
    assert_eq!(recv(&mut ws).await["t"], "subscribed");
    listening(&vk).await;

    vk.restart().await;
    let mut seen = vec![];
    while let Some(m) = recv_matching(&mut ws, Duration::from_secs(10), |_| true).await {
        seen.push(m["t"].as_str().unwrap_or_default().to_string());
    }
    assert!(seen.contains(&"bye".to_string()), "{seen:?}");
    assert!(!seen.contains(&"regrant".to_string()), "{seen:?}");
    srv.stop().await.unwrap();
}
