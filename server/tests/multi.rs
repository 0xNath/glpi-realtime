//! Two server instances on the same Valkey (behind one nginx, or during a rolling restart):
//! what one user does on instance A reaches a user on instance B.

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

async fn on_item(addr: std::net::SocketAddr, tok: &str, room: &str) -> Ws {
    let mut ws = connect(addr, Some(ORIGIN), Some(tok)).await.unwrap();
    recv(&mut ws).await;
    send(&mut ws, json!({"v":1,"t":"sub","room":room})).await;
    assert_eq!(recv(&mut ws).await["t"], "subscribed");
    ws
}

#[tokio::test]
async fn presence_locks_drafts_and_events_cross_instances() {
    let vk = valkey_or_skip!();
    let (a_srv, a_addr) = start(config(&vk)).await;
    let (b_srv, b_addr) = start(config(&vk)).await;
    let alice = session(&vk, 10, "Alice").await;
    let bob = session(&vk, 11, "Bob").await;
    let flags = [
        ("read", "1"),
        ("update", "1"),
        ("add_followup", "1"),
        ("see_private_followup", "1"),
    ];
    grant(&vk, &alice, "Ticket:5", &flags).await;
    grant(&vk, &bob, "Ticket:5", &flags).await;

    let mut a = on_item(a_addr, &alice, "Ticket:5").await; // instance A
    recv_presence(&mut a, "Ticket:5").await;
    let mut b = on_item(b_addr, &bob, "Ticket:5").await; // instance B

    // Presence.
    assert_eq!(present(&recv_presence(&mut b, "Ticket:5").await), [10, 11]);
    assert_eq!(
        present(&recv_presence(&mut a, "Ticket:5").await),
        [10, 11],
        "A learns about Bob on B"
    );

    // Fields lock taken on A, seen on B, refused to Bob.
    send(&mut a, json!({"v":1,"id":1,"t":"lock","room":"Ticket:5"})).await;
    let seen = recv_matching(&mut b, Duration::from_secs(3), |m| {
        m["t"] == "lock" && m["scope"] == "fields" && !m["holder"].is_null()
    })
    .await
    .unwrap();
    assert_eq!(seen["holder"]["id"], 10);
    send(&mut b, json!({"v":1,"id":2,"t":"lock","room":"Ticket:5"})).await;
    let r = recv_matching(&mut b, Duration::from_secs(3), |m| m["id"] == 2)
        .await
        .unwrap();
    assert_eq!(r["holder"]["id"], 10, "one lock for all instances");

    // Shared draft written on A, followed from B.
    send(
        &mut a,
        json!({"v":1,"t":"draft","room":"Ticket:5","kind":"followup","html":"<p>sur A</p>"}),
    )
    .await;
    recv_matching(&mut b, Duration::from_secs(3), |m| {
        m["t"] == "draft_info" && !m["writer"].is_null()
    })
    .await
    .unwrap();
    send(
        &mut b,
        json!({"v":1,"t":"draft_watch","room":"Ticket:5","kind":"followup","on":true}),
    )
    .await;
    assert_eq!(
        recv_matching(&mut b, Duration::from_secs(3), |m| m["t"] == "draft")
            .await
            .unwrap()["draft"]["html"],
        "<p>sur A</p>"
    );
    send(
        &mut a,
        json!({"v":1,"t":"draft","room":"Ticket:5","kind":"followup","html":"<p>sur A, suite</p>"}),
    )
    .await;
    assert_eq!(
        recv_matching(&mut b, Duration::from_secs(3), |m| m["t"] == "draft")
            .await
            .unwrap()["draft"]["html"],
        "<p>sur A, suite</p>",
        "live across instances"
    );

    // Item events reach both instances.
    let batch: Value = json!({"room":"Ticket:5","events":[{"kind":"item.update"}]});
    let _: i64 = vk.client.publish("rt:ev", batch.to_string()).await.unwrap();
    for ws in [&mut a, &mut b] {
        assert!(
            recv_matching(ws, Duration::from_secs(3), |m| m["t"] == "event")
                .await
                .is_some()
        );
    }

    // Instance A stops (restart): Alice's presence and lock go for Bob too, in any order.
    a_srv.stop().await.unwrap();
    let (mut left, mut freed) = (false, false);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    while !(left && freed) && tokio::time::Instant::now() < deadline {
        let Some(m) = recv_matching(&mut b, Duration::from_secs(1), |m| {
            m["t"] == "presence" || m["t"] == "lock"
        })
        .await
        else {
            continue;
        };
        left |= m["t"] == "presence" && present(&m) == [11];
        freed |= m["t"] == "lock" && m["scope"] == "fields" && m["holder"].is_null();
    }
    assert!(left, "Alice left with her instance");
    assert!(freed, "the lock of a stopped instance is released");
    b_srv.stop().await.unwrap();
}

#[tokio::test]
async fn rolling_restart_handoff_and_notifications_cross_instances() {
    let vk = valkey_or_skip!();
    let (a_srv, a_addr) = start(config(&vk)).await;
    let (b_srv, b_addr) = start(config(&vk)).await;
    let alice = session(&vk, 10, "Alice").await;
    let bob = session(&vk, 11, "Bob").await;
    let flags = [
        ("read", "1"),
        ("update", "1"),
        ("add_followup", "1"),
        ("see_private_followup", "1"),
    ];
    grant(&vk, &alice, "Ticket:8", &flags).await;
    grant(&vk, &bob, "Ticket:8", &flags).await;

    let mut a = on_item(a_addr, &alice, "Ticket:8").await; // instance A
    recv_presence(&mut a, "Ticket:8").await;
    let mut b = on_item(b_addr, &bob, "Ticket:8").await; // instance B
    recv_presence(&mut b, "Ticket:8").await;

    // 1. Notifications published via Valkey reach recipients across both instances.
    let notif = json!({
        "by": {"id": 0, "name": ""},
        "notify": [{"to": [10, 11], "kind": "commented", "item": "Ticket:8"}]
    });
    let _: i64 = vk.client.publish("rt:ev", notif.to_string()).await.unwrap();
    for ws in [&mut a, &mut b] {
        let m = recv_matching(ws, Duration::from_secs(3), |m| {
            m["t"] == "notification" && m["kind"] == "commented" && m["room"] == "Ticket:8"
        })
        .await;
        assert!(m.is_some(), "notification delivered across instances");
    }

    // 2. Cross-instance draft_request -> draft_handoff -> draft_take with metadata intact.
    send(
        &mut a,
        json!({
            "v": 1,
            "t": "draft",
            "room": "Ticket:8",
            "kind": "followup",
            "draft_id": "ha_draft_1",
            "html": "<p>written on A</p>",
            "meta": {"requesttypes_id": "3"}
        }),
    )
    .await;
    recv_matching(&mut b, Duration::from_secs(3), |m| {
        m["t"] == "draft_info" && m["draft_id"] == "ha_draft_1" && m["writer"]["id"] == 10
    })
    .await
    .unwrap();

    send(
        &mut b,
        json!({"v": 1, "t": "draft_request", "room": "Ticket:8", "kind": "followup", "draft_id": "ha_draft_1"}),
    )
    .await;
    let req = recv_matching(&mut a, Duration::from_secs(3), |m| {
        m["t"] == "draft_request" && m["draft_id"] == "ha_draft_1" && m["by"]["id"] == 11
    })
    .await
    .unwrap();
    let bob_conn = req["by"]["conn"].as_str().unwrap().to_string();

    send(
        &mut a,
        json!({
            "v": 1,
            "t": "draft_handoff",
            "room": "Ticket:8",
            "kind": "followup",
            "draft_id": "ha_draft_1",
            "to_conn": bob_conn
        }),
    )
    .await;
    let handed = recv_matching(&mut b, Duration::from_secs(3), |m| {
        m["t"] == "draft" && m["draft_id"] == "ha_draft_1" && m["draft"]["writer"]["id"] == 11
    })
    .await
    .unwrap();
    assert_eq!(handed["draft"]["html"], "<p>written on A</p>");
    assert_eq!(handed["draft"]["meta"]["requesttypes_id"], "3");
    let handoff_rev = handed["draft"]["rev"].as_u64().unwrap();

    // 3. Bob updates the draft on instance B, then instance B stops (rolling restart).
    send(
        &mut b,
        json!({
            "v": 1,
            "t": "draft",
            "room": "Ticket:8",
            "kind": "followup",
            "draft_id": "ha_draft_1",
            "html": "<p>continued on B</p>",
            "meta": {"requesttypes_id": "4"}
        }),
    )
    .await;
    // Wait specifically for the post-handoff revision so we do not match the earlier
    // `draft_info` emitted by `draft_handoff` itself before Bob's write lands in Valkey.
    recv_matching(&mut a, Duration::from_secs(3), |m| {
        m["t"] == "draft_info"
            && m["draft_id"] == "ha_draft_1"
            && m["writer"]["id"] == 11
            && m["rev"].as_u64().is_some_and(|r| r > handoff_rev)
    })
    .await
    .unwrap();

    b_srv.stop().await.unwrap();
    let away = recv_matching(&mut a, Duration::from_secs(5), |m| {
        m["t"] == "draft_info" && m["draft_id"] == "ha_draft_1" && m["away"] == true
    })
    .await;
    assert!(
        away.is_some(),
        "Alice sees Bob's draft marked away after B stops"
    );

    // 4. Bob reconnects on surviving instance A and resumes his own draft intact.
    let mut b2 = on_item(a_addr, &bob, "Ticket:8").await;
    send(
        &mut b2,
        json!({"v": 1, "id": 42, "t": "draft_take", "room": "Ticket:8", "kind": "followup", "draft_id": "ha_draft_1"}),
    )
    .await;
    let resumed = recv_matching(&mut b2, Duration::from_secs(3), |m| {
        m["t"] == "draft" && m["draft_id"] == "ha_draft_1" && !m["draft"].is_null()
    })
    .await
    .unwrap();
    assert_eq!(resumed["draft"]["html"], "<p>continued on B</p>");
    assert_eq!(resumed["draft"]["meta"]["requesttypes_id"], "4");

    a_srv.stop().await.unwrap();
}

#[tokio::test]
async fn cross_instance_handoff_refuses_unauthorized_target() {
    let vk = valkey_or_skip!();
    let (a_srv, a_addr) = start(config(&vk)).await;
    let (b_srv, b_addr) = start(config(&vk)).await;

    let alice = session(&vk, 20, "Alice").await;
    let req = session(&vk, 21, "Requester").await;
    let tech = [
        ("read", "1"),
        ("add_followup", "1"),
        ("see_private_followup", "1"),
    ];
    grant(&vk, &alice, "Ticket:9", &tech).await;
    grant(&vk, &req, "Ticket:9", &[("read", "1")]).await;

    let mut a = on_item(a_addr, &alice, "Ticket:9").await;
    // Connect Requester on instance B and capture their conn ID from hello.
    let mut r = connect(b_addr, Some(ORIGIN), Some(&req)).await.unwrap();
    let r_hello = recv(&mut r).await;
    let req_conn = r_hello["conn"].as_str().unwrap().to_string();
    send(
        &mut r,
        json!({"v": 1, "id": 1, "t": "sub", "room": "Ticket:9"}),
    )
    .await;
    recv_matching(&mut r, Duration::from_secs(3), |m| m["t"] == "subscribed")
        .await
        .unwrap();

    // Alice creates a private draft on instance A.
    send(
        &mut a,
        json!({"v": 1, "id": 2, "t": "draft", "room": "Ticket:9", "kind": "followup", "draft_id": "priv1", "html": "<p>secret</p>", "private": true}),
    )
    .await;
    recv_matching(&mut a, Duration::from_secs(3), |m| {
        m["t"] == "draft_info" && m["draft_id"] == "priv1"
    })
    .await
    .unwrap();

    // Cross-instance handoff targeting read-only Requester on instance B must be refused as forbidden.
    send(
        &mut a,
        json!({"v": 1, "id": 3, "t": "draft_handoff", "room": "Ticket:9", "kind": "followup", "draft_id": "priv1", "to_conn": req_conn}),
    )
    .await;
    let err = recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 3)
        .await
        .unwrap();
    assert_eq!(
        err["t"], "error",
        "unauthorized remote target refused: {err}"
    );
    assert_eq!(err["code"], "forbidden");

    b_srv.stop().await.unwrap();
    a_srv.stop().await.unwrap();
}
