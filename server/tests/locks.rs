mod common;

use std::time::Duration;

use common::*;
use serde_json::{Value, json};

macro_rules! valkey_or_skip {
    () => {
        match valkey().await {
            Some(v) => v,
            None => return eprintln!("valkey-server not found: test skipped"),
        }
    };
}

const EDIT: &[(&str, &str)] = &[("read", "1"), ("update", "1")];

/// Connected and subscribed; returns the socket and its connection id.
async fn editor(addr: std::net::SocketAddr, tok: &str, room: &str) -> (Ws, String) {
    let mut ws = connect(addr, Some(ORIGIN), Some(tok)).await.unwrap();
    let hello = recv(&mut ws).await;
    send(&mut ws, json!({"v":1,"t":"sub","room":room})).await;
    assert_eq!(recv(&mut ws).await["t"], "subscribed");
    assert_eq!(
        recv_lock(&mut ws, room).await["holder"],
        Value::Null,
        "state sent after subscribing"
    );
    assert_eq!(
        recv_lock_scope(&mut ws, room, "solution").await["holder"],
        Value::Null
    );
    (ws, hello["conn"].as_str().unwrap().to_string())
}

async fn lock(ws: &mut Ws, room: &str, force: bool) -> Value {
    send(
        ws,
        json!({"v":1,"id":9,"t":"lock","room":room,"force":force}),
    )
    .await;
    recv_matching(ws, Duration::from_secs(3), |m| m["id"] == 9)
        .await
        .unwrap()
}

#[tokio::test]
async fn one_editor_at_a_time() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 10, "Alice").await;
    let bob = session(&vk, 11, "Bob").await;
    grant(&vk, &alice, "Ticket:5", EDIT).await;
    grant(&vk, &bob, "Ticket:5", EDIT).await;
    let (mut a, a_conn) = editor(addr, &alice, "Ticket:5").await;
    let (mut b, _) = editor(addr, &bob, "Ticket:5").await;

    let r = lock(&mut a, "Ticket:5", false).await;
    assert_eq!(r["t"], "lock");
    assert_eq!(r["holder"]["conn"], a_conn.as_str(), "Alice holds it");
    assert_eq!(r["holder"]["name"], "Alice");
    let seen = recv_lock(&mut b, "Ticket:5").await;
    assert_eq!(seen["holder"]["id"], 10, "Bob is told");

    let r = lock(&mut b, "Ticket:5", false).await;
    assert_eq!(r["holder"]["id"], 10, "Bob cannot take it");
    let r = lock(&mut b, "Ticket:5", true).await;
    assert_eq!(
        r["holder"]["id"], 10,
        "nor force it while Alice's tab is active"
    );

    // Renewal keeps the same holder and does not broadcast.
    assert_eq!(
        lock(&mut a, "Ticket:5", false).await["holder"]["since"],
        seen["holder"]["since"]
    );
    assert!(
        recv_matching(&mut b, Duration::from_millis(500), |m| m["t"] == "lock")
            .await
            .is_none()
    );

    // Alice's tab goes to the background: Bob may take over.
    send(&mut a, json!({"v":1,"t":"activity","active":false})).await;
    send(&mut a, json!({"v":1,"t":"ping"})).await;
    recv(&mut a).await;
    let r = lock(&mut b, "Ticket:5", true).await;
    assert_eq!(r["holder"]["id"], 11, "taken over");
    assert_eq!(
        recv_lock(&mut a, "Ticket:5").await["holder"]["id"],
        11,
        "Alice learns she lost it"
    );

    // Bob saves and releases.
    send(&mut b, json!({"v":1,"id":3,"t":"unlock","room":"Ticket:5"})).await;
    let r = recv_matching(&mut b, Duration::from_secs(3), |m| m["id"] == 3)
        .await
        .unwrap();
    assert_eq!(r["holder"], Value::Null);
    assert_eq!(recv_lock(&mut a, "Ticket:5").await["holder"], Value::Null);
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn disconnection_releases_and_newcomers_see_the_holder() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 20, "Alice").await;
    let bob = session(&vk, 21, "Bob").await;
    grant(&vk, &alice, "Ticket:6", EDIT).await;
    grant(&vk, &bob, "Ticket:6", EDIT).await;
    let (mut a, _) = editor(addr, &alice, "Ticket:6").await;
    lock(&mut a, "Ticket:6", false).await;

    let mut b = connect(addr, Some(ORIGIN), Some(&bob)).await.unwrap();
    recv(&mut b).await;
    send(&mut b, json!({"v":1,"t":"sub","room":"Ticket:6"})).await;
    assert_eq!(recv(&mut b).await["t"], "subscribed");
    assert_eq!(
        recv_lock(&mut b, "Ticket:6").await["holder"]["id"],
        20,
        "newcomer sees who edits"
    );

    a.close(None).await.unwrap();
    assert_eq!(
        recv_lock(&mut b, "Ticket:6").await["holder"],
        Value::Null,
        "closing the tab releases"
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn editing_needs_the_update_right() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let reader = session(&vk, 30, "Reader").await;
    grant(&vk, &reader, "Ticket:7", &[("read", "1"), ("update", "0")]).await;
    let (mut r, _) = editor(addr, &reader, "Ticket:7").await;
    let m = lock(&mut r, "Ticket:7", false).await;
    assert_eq!(
        (m["t"].as_str(), m["code"].as_str()),
        (Some("error"), Some("forbidden"))
    );
    let m = lock(&mut r, "Ticket:8", false).await;
    assert_eq!(m["code"], "forbidden", "not subscribed");
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn a_lock_not_renewed_expires() {
    let vk = valkey_or_skip!();
    let mut cfg = config(&vk);
    cfg.locks.ttl_secs = 3;
    cfg.locks.sweep_secs = 1;
    let (srv, addr) = start(cfg).await;
    let alice = session(&vk, 40, "Alice").await;
    let bob = session(&vk, 41, "Bob").await;
    grant(&vk, &alice, "Ticket:9", EDIT).await;
    grant(&vk, &bob, "Ticket:9", EDIT).await;
    let (mut a, _) = editor(addr, &alice, "Ticket:9").await;
    let (mut b, _) = editor(addr, &bob, "Ticket:9").await;
    lock(&mut a, "Ticket:9", false).await;
    assert_eq!(recv_lock(&mut b, "Ticket:9").await["holder"]["id"], 40);
    // Alice stays connected but stops editing (no renewal).
    let m = recv_matching(&mut b, Duration::from_secs(6), |m| m["t"] == "lock")
        .await
        .unwrap();
    assert_eq!(m["holder"], Value::Null);
    let _ = &mut a;
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn one_solution_writer_at_a_time() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 50, "Alice").await;
    let bob = session(&vk, 51, "Bob").await;
    let carol = session(&vk, 52, "Carol").await;
    grant(&vk, &alice, "Ticket:11", &[("read", "1"), ("solve", "1")]).await;
    grant(
        &vk,
        &bob,
        "Ticket:11",
        &[("read", "1"), ("solve", "1"), ("update", "1")],
    )
    .await;
    grant(&vk, &carol, "Ticket:11", &[("read", "1"), ("update", "1")]).await;
    let (mut a, _) = editor(addr, &alice, "Ticket:11").await;
    let (mut b, _) = editor(addr, &bob, "Ticket:11").await;
    let (mut c, _) = editor(addr, &carol, "Ticket:11").await;

    send(
        &mut a,
        json!({"v":1,"id":1,"t":"lock","room":"Ticket:11","scope":"solution"}),
    )
    .await;
    let r = recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 1)
        .await
        .unwrap();
    assert_eq!(
        (r["scope"].as_str(), r["holder"]["id"].as_u64()),
        (Some("solution"), Some(50))
    );
    assert_eq!(
        recv_lock_scope(&mut b, "Ticket:11", "solution").await["holder"]["id"],
        50
    );

    // Independent from the fields lock.
    assert_eq!(lock(&mut b, "Ticket:11", false).await["holder"]["id"], 51);
    send(
        &mut b,
        json!({"v":1,"id":2,"t":"lock","room":"Ticket:11","scope":"solution"}),
    )
    .await;
    let r = recv_matching(&mut b, Duration::from_secs(3), |m| m["id"] == 2)
        .await
        .unwrap();
    assert_eq!(
        r["holder"]["id"], 50,
        "Bob cannot write a solution meanwhile"
    );

    send(
        &mut c,
        json!({"v":1,"id":3,"t":"lock","room":"Ticket:11","scope":"solution"}),
    )
    .await;
    let r = recv_matching(&mut c, Duration::from_secs(3), |m| m["id"] == 3)
        .await
        .unwrap();
    assert_eq!(r["code"], "forbidden", "solving needs GLPI's solve right");

    a.close(None).await.unwrap();
    assert_eq!(
        recv_lock_scope(&mut b, "Ticket:11", "solution").await["holder"],
        Value::Null
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn composing_is_shown_in_presence() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 60, "Alice").await;
    let bob = session(&vk, 61, "Bob").await;
    grant(&vk, &alice, "Ticket:12", &[("read", "1")]).await;
    grant(&vk, &bob, "Ticket:12", &[("read", "1")]).await;
    let (mut a, _) = editor(addr, &alice, "Ticket:12").await;
    let (mut b, _) = editor(addr, &bob, "Ticket:12").await;
    recv_presence(&mut a, "Ticket:12").await;

    send(
        &mut a,
        json!({"v":1,"t":"compose","room":"Ticket:12","kind":"followup"}),
    )
    .await;
    let p = recv_matching(&mut b, Duration::from_secs(3), |m| {
        m["t"] == "presence"
            && m["users"]
                .as_array()
                .unwrap()
                .iter()
                .any(|u| u["composing"] == "followup")
    })
    .await
    .expect("Bob sees Alice writing");
    assert_eq!(
        p["users"]
            .as_array()
            .unwrap()
            .iter()
            .find(|u| u["id"] == 60)
            .unwrap()["composing"],
        "followup"
    );

    send(
        &mut a,
        json!({"v":1,"t":"compose","room":"Ticket:12","kind":null}),
    )
    .await;
    recv_matching(&mut b, Duration::from_secs(3), |m| {
        m["t"] == "presence"
            && m["users"]
                .as_array()
                .unwrap()
                .iter()
                .all(|u| u.get("composing").is_none())
    })
    .await
    .expect("done writing");

    send(
        &mut a,
        json!({"v":1,"id":4,"t":"compose","room":"Ticket:12","kind":"<script>"}),
    )
    .await;
    assert_eq!(recv(&mut a).await["code"], "bad_request");
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn fields_held_for_a_solution_or_a_pending_answer() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let tech = session(&vk, 70, "Tech").await;
    let other = session(&vk, 71, "Other").await;
    let requester = session(&vk, 72, "Requester").await;
    // An assigned technician may solve without the general update right.
    grant(
        &vk,
        &tech,
        "Ticket:13",
        &[("read", "1"), ("solve", "1"), ("add_followup", "1")],
    )
    .await;
    grant(&vk, &other, "Ticket:13", EDIT).await;
    grant(
        &vk,
        &requester,
        "Ticket:13",
        &[("read", "1"), ("add_followup", "0")],
    )
    .await;
    let (mut t, _) = editor(addr, &tech, "Ticket:13").await;
    let (mut o, _) = editor(addr, &other, "Ticket:13").await;
    let (mut q, _) = editor(addr, &requester, "Ticket:13").await;

    send(
        &mut t,
        json!({"v":1,"id":1,"t":"lock","room":"Ticket:13","reason":"solution"}),
    )
    .await;
    let r = recv_matching(&mut t, Duration::from_secs(3), |m| m["id"] == 1)
        .await
        .unwrap();
    assert_eq!(
        (r["holder"]["id"].as_u64(), r["holder"]["reason"].as_str()),
        (Some(70), Some("solution"))
    );
    let seen = recv_lock(&mut o, "Ticket:13").await;
    assert_eq!(
        seen["holder"]["reason"], "solution",
        "the others know why the fields are held"
    );
    assert_eq!(
        lock(&mut o, "Ticket:13", false).await["holder"]["id"],
        70,
        "and cannot edit them"
    );

    // Same holder, other reason: told again.
    send(
        &mut t,
        json!({"v":1,"t":"lock","room":"Ticket:13","reason":"pending"}),
    )
    .await;
    assert_eq!(
        recv_lock(&mut o, "Ticket:13").await["holder"]["reason"],
        "pending"
    );
    // A renewal for the same reason is not broadcast.
    send(
        &mut t,
        json!({"v":1,"t":"lock","room":"Ticket:13","reason":"pending"}),
    )
    .await;
    assert!(
        recv_matching(&mut o, Duration::from_millis(500), |m| m["t"] == "lock")
            .await
            .is_none()
    );

    send(
        &mut q,
        json!({"v":1,"id":2,"t":"lock","room":"Ticket:13","reason":"pending"}),
    )
    .await;
    let r = recv_matching(&mut q, Duration::from_secs(3), |m| m["id"] == 2)
        .await
        .unwrap();
    assert_eq!(r["code"], "forbidden", "needs the right to add the answer");
    send(
        &mut q,
        json!({"v":1,"id":3,"t":"lock","room":"Ticket:13","reason":"delete_all"}),
    )
    .await;
    let r = recv_matching(&mut q, Duration::from_secs(3), |m| m["id"] == 3)
        .await
        .unwrap();
    assert_eq!(r["code"], "bad_request");
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn unlock_requires_room_subscription_and_does_not_disclose_holder() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 70, "Alice").await;
    let outsider = session(&vk, 71, "Outsider").await;
    grant(&vk, &alice, "Ticket:99", EDIT).await;
    let (mut a, _) = editor(addr, &alice, "Ticket:99").await;
    lock(&mut a, "Ticket:99", false).await;

    // Outsider has no grant and is not subscribed to Ticket:99.
    let mut o = connect(addr, Some(ORIGIN), Some(&outsider)).await.unwrap();
    recv(&mut o).await;
    send(
        &mut o,
        json!({"v":1,"id":55,"t":"unlock","room":"Ticket:99","scope":"fields"}),
    )
    .await;
    let r = recv_matching(&mut o, Duration::from_secs(3), |m| m["id"] == 55)
        .await
        .unwrap();
    assert_eq!(
        r["t"], "error",
        "outsider must not receive lock holder: {r}"
    );
    assert_eq!(r["code"], "forbidden");
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn requester_with_only_add_followup_cannot_hold_fields_for_pending() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let requester = session(&vk, 75, "Requester").await;
    grant(
        &vk,
        &requester,
        "Ticket:14",
        &[
            ("read", "1"),
            ("see_public_followup", "1"),
            ("add_followup", "1"),
        ],
    )
    .await;
    let (mut q, _) = editor(addr, &requester, "Ticket:14").await;

    send(
        &mut q,
        json!({"v":1,"id":7,"t":"lock","room":"Ticket:14","scope":"fields","reason":"pending"}),
    )
    .await;
    let r = recv_matching(&mut q, Duration::from_secs(3), |m| m["id"] == 7)
        .await
        .unwrap();
    assert_eq!(
        (r["t"].as_str(), r["code"].as_str()),
        (Some("error"), Some("forbidden")),
        "self-service requester must not lock fields with reason=pending: {r}"
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn preexisting_lock_on_other_instance_expires_via_sweep() {
    use fred::prelude::*;

    let vk = valkey_or_skip!();
    let mut cfg = config(&vk);
    cfg.locks.sweep_secs = 1;
    let (srv, addr) = start(cfg).await;
    let bob = session(&vk, 76, "Bob").await;
    grant(&vk, &bob, "Ticket:90", EDIT).await;

    // Seed a pre-existing fields lock (as if held on another crashed instance) with 2 s TTL.
    let holder_json = json!({
        "conn": "dead-remote-conn",
        "id": 99,
        "name": "GhostEditor",
        "since": 1
    })
    .to_string();
    let _: () = vk
        .client
        .set(
            "rt:l:Ticket:90",
            holder_json,
            Some(Expiration::EX(2)),
            None,
            false,
        )
        .await
        .unwrap();

    let mut b = connect(addr, Some(ORIGIN), Some(&bob)).await.unwrap();
    recv(&mut b).await; // hello
    send(&mut b, json!({"v":1,"t":"sub","room":"Ticket:90"})).await;
    assert_eq!(recv(&mut b).await["t"], "subscribed");
    assert_eq!(
        recv_lock(&mut b, "Ticket:90").await["holder"]["id"],
        99,
        "Bob sees pre-existing lock on subscribe"
    );
    assert_eq!(
        recv_lock_scope(&mut b, "Ticket:90", "solution").await["holder"],
        serde_json::Value::Null
    );

    // Once the 2 s TTL expires, Locks::sweep must detect expiry and push holder: null.
    let expired = recv_matching(&mut b, Duration::from_secs(6), |m| {
        m["t"] == "lock"
            && m["room"] == "Ticket:90"
            && m["scope"] == "fields"
            && m["holder"].is_null()
    })
    .await;
    assert!(
        expired.is_some(),
        "Locks::sweep must detect TTL expiry of pre-existing lock seeded via state()"
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn state_seeding_does_not_suppress_refresh_broadcast() {
    use fred::prelude::*;

    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 77, "Alice").await;
    let bob = session(&vk, 78, "Bob").await;
    grant(&vk, &alice, "Ticket:91", EDIT).await;
    grant(&vk, &bob, "Ticket:91", EDIT).await;

    // 1. Alice joins while Ticket:91 is unlocked (`known` has no entry for Ticket:91).
    let mut a = connect(addr, Some(ORIGIN), Some(&alice)).await.unwrap();
    recv(&mut a).await;
    send(&mut a, json!({"v":1,"t":"sub","room":"Ticket:91"})).await;
    assert_eq!(recv(&mut a).await["t"], "subscribed");
    assert!(recv_lock(&mut a, "Ticket:91").await["holder"].is_null());
    assert!(recv_lock_scope(&mut a, "Ticket:91", "solution").await["holder"].is_null());

    // 2. A remote instance writes a fields lock in Valkey before its `rt:lc` notification arrives.
    let holder_json = json!({
        "conn": "remote-editor-conn",
        "id": 99,
        "name": "RemoteEditor",
        "since": 1
    })
    .to_string();
    let _: () = vk
        .client
        .set(
            "rt:l:Ticket:91",
            holder_json,
            Some(Expiration::EX(30)),
            None,
            false,
        )
        .await
        .unwrap();

    // 3. Bob joins and triggers `locks.state()`, seeding `Known::Seeded` (NOT `Known::Broadcast`).
    let mut b = connect(addr, Some(ORIGIN), Some(&bob)).await.unwrap();
    recv(&mut b).await;
    send(&mut b, json!({"v":1,"t":"sub","room":"Ticket:91"})).await;
    assert_eq!(recv(&mut b).await["t"], "subscribed");
    assert_eq!(recv_lock(&mut b, "Ticket:91").await["holder"]["id"], 99);

    // 4. Now the remote `rt:lc` change notification arrives, invoking `locks.refresh()`.
    //    `Known::Seeded` must NOT suppress the broadcast: Alice must receive Lock(99).
    let _: () = vk
        .client
        .publish(
            "rt:lc",
            json!({"room":"Ticket:91","scope":"fields","from":"other-instance"}).to_string(),
        )
        .await
        .unwrap();
    let pushed = recv_matching(&mut a, Duration::from_secs(3), |m| {
        m["t"] == "lock"
            && m["room"] == "Ticket:91"
            && m["scope"] == "fields"
            && m["holder"]["id"] == 99
    })
    .await;
    assert!(
        pushed.is_some(),
        "locks.state() seeding must not suppress refresh() broadcast to existing local members"
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn partial_right_downgrade_releases_unauthorized_locks() {
    use fred::prelude::*;

    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 79, "Alice").await;
    let bob = session(&vk, 80, "Bob").await;
    grant(
        &vk,
        &alice,
        "Ticket:92",
        &[("read", "1"), ("update", "1"), ("solve", "1")],
    )
    .await;
    grant(
        &vk,
        &bob,
        "Ticket:92",
        &[("read", "1"), ("update", "1"), ("solve", "1")],
    )
    .await;

    let (mut a, _) = editor(addr, &alice, "Ticket:92").await;
    let (mut b, _) = editor(addr, &bob, "Ticket:92").await;

    // Alice holds both fields and solution locks while active.
    send(
        &mut a,
        json!({"v":1,"id":1,"t":"lock","room":"Ticket:92","scope":"fields"}),
    )
    .await;
    assert_eq!(
        recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 1)
            .await
            .unwrap()["holder"]["id"],
        79
    );
    send(
        &mut a,
        json!({"v":1,"id":2,"t":"lock","room":"Ticket:92","scope":"solution"}),
    )
    .await;
    assert_eq!(
        recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 2)
            .await
            .unwrap()["holder"]["id"],
        79
    );
    // Drain Bob's initial lock notifications.
    recv_matching(&mut b, Duration::from_secs(3), |m| {
        m["t"] == "lock" && m["scope"] == "solution" && m["holder"]["id"] == 79
    })
    .await
    .unwrap();

    // Admin downgrades Alice to read-only (keeping `read`, dropping `update` and `solve`).
    let hash = glpi_realtime::auth::token_hash(&alice);
    let _: i64 = vk
        .client
        .del(format!("rt:g:{hash}:Ticket:92"))
        .await
        .unwrap();
    grant(&vk, &alice, "Ticket:92", &[("read", "1")]).await;
    let _: i64 = vk
        .client
        .publish(
            "rt:ev",
            json!({"room":"Ticket:92","by":{"id":1,"name":"Admin"},"regrant":true,"sessions":[hash],"events":[]}).to_string(),
        )
        .await
        .unwrap();
    recv_matching(&mut a, Duration::from_secs(3), |m| m["t"] == "regrant")
        .await
        .unwrap();

    // Alice re-subscribes while staying active.
    send(&mut a, json!({"v":1,"id":3,"t":"sub","room":"Ticket:92"})).await;
    assert_eq!(
        recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 3)
            .await
            .unwrap()["t"],
        "subscribed"
    );

    // Both fields and solution locks must be released immediately.
    let mut fields_released = false;
    let mut solution_released = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while (!fields_released || !solution_released) && tokio::time::Instant::now() < deadline {
        let Some(m) = recv_matching(&mut b, Duration::from_secs(1), |m| {
            m["t"] == "lock" && m["room"] == "Ticket:92" && m["holder"].is_null()
        })
        .await
        else {
            break;
        };
        if m["scope"] == "fields" {
            fields_released = true;
        } else if m["scope"] == "solution" {
            solution_released = true;
        }
    }
    assert!(
        fields_released && solution_released,
        "downgraded user's unauthorized locks must be released (fields={fields_released}, solution={solution_released})"
    );

    // Bob can now acquire the fields lock immediately without force.
    send(
        &mut b,
        json!({"v":1,"id":4,"t":"lock","room":"Ticket:92","scope":"fields","force":false}),
    )
    .await;
    assert_eq!(
        recv_matching(&mut b, Duration::from_secs(3), |m| m["id"] == 4)
            .await
            .unwrap()["holder"]["id"],
        80
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn partial_right_downgrade_checks_fields_lock_reason_pending_and_solution() {
    use fred::prelude::*;

    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 81, "Alice").await;
    let bob = session(&vk, 82, "Bob").await;
    let alice_hash = glpi_realtime::auth::token_hash(&alice);
    grant(
        &vk,
        &alice,
        "Ticket:93",
        &[
            ("read", "1"),
            ("update", "1"),
            ("solve", "1"),
            ("add_followup", "1"),
            ("see_private_followup", "1"),
        ],
    )
    .await;
    grant(
        &vk,
        &bob,
        "Ticket:93",
        &[("read", "1"), ("update", "1"), ("solve", "1")],
    )
    .await;

    let (mut a, _) = editor(addr, &alice, "Ticket:93").await;
    let (mut b, _) = editor(addr, &bob, "Ticket:93").await;

    // 1. Alice holds `fields` with reason="pending".
    send(
        &mut a,
        json!({"v":1,"id":1,"t":"lock","room":"Ticket:93","scope":"fields","reason":"pending"}),
    )
    .await;
    assert_eq!(
        recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 1)
            .await
            .unwrap()["holder"]["reason"],
        "pending"
    );
    recv_matching(&mut b, Duration::from_secs(3), |m| {
        m["t"] == "lock" && m["scope"] == "fields" && m["holder"]["id"] == 81
    })
    .await
    .unwrap();

    // Downgrade 1: drop `update` & `solve`, keep `add_followup + see_private_followup`.
    // `reason="pending"` is still authorized -> Alice MUST keep the fields lock.
    let _: i64 = vk
        .client
        .del(format!("rt:g:{alice_hash}:Ticket:93"))
        .await
        .unwrap();
    grant(
        &vk,
        &alice,
        "Ticket:93",
        &[
            ("read", "1"),
            ("add_followup", "1"),
            ("see_private_followup", "1"),
        ],
    )
    .await;
    let _: i64 = vk
        .client
        .publish(
            "rt:ev",
            json!({"room":"Ticket:93","by":{"id":1,"name":"Admin"},"regrant":true,"sessions":[alice_hash],"events":[]}).to_string(),
        )
        .await
        .unwrap();
    recv_matching(&mut a, Duration::from_secs(3), |m| m["t"] == "regrant")
        .await
        .unwrap();
    send(&mut a, json!({"v":1,"id":2,"t":"sub","room":"Ticket:93"})).await;
    assert_eq!(
        recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 2)
            .await
            .unwrap()["t"],
        "subscribed"
    );
    send(
        &mut b,
        json!({"v":1,"id":3,"t":"lock","room":"Ticket:93","scope":"fields","force":false}),
    )
    .await;
    assert_eq!(
        recv_matching(&mut b, Duration::from_secs(3), |m| m["id"] == 3)
            .await
            .unwrap()["holder"]["id"],
        81,
        "pending fields lock must remain held while add_followup + see_private_followup are kept"
    );

    // Downgrade 2: drop `see_private_followup` (keep `read + add_followup`).
    // `reason="pending"` is no longer authorized -> fields lock MUST be released immediately.
    let _: i64 = vk
        .client
        .del(format!("rt:g:{alice_hash}:Ticket:93"))
        .await
        .unwrap();
    grant(
        &vk,
        &alice,
        "Ticket:93",
        &[("read", "1"), ("add_followup", "1")],
    )
    .await;
    let _: i64 = vk
        .client
        .publish(
            "rt:ev",
            json!({"room":"Ticket:93","by":{"id":1,"name":"Admin"},"regrant":true,"sessions":[alice_hash],"events":[]}).to_string(),
        )
        .await
        .unwrap();
    recv_matching(&mut a, Duration::from_secs(3), |m| m["t"] == "regrant")
        .await
        .unwrap();
    send(&mut a, json!({"v":1,"id":4,"t":"sub","room":"Ticket:93"})).await;
    assert_eq!(
        recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 4)
            .await
            .unwrap()["t"],
        "subscribed"
    );
    let released_pending = recv_matching(&mut b, Duration::from_secs(3), |m| {
        m["t"] == "lock" && m["scope"] == "fields" && m["holder"].is_null()
    })
    .await;
    assert!(
        released_pending.is_some(),
        "pending fields lock must be released when see_private_followup is revoked"
    );

    // 2. Restore `update + solve`; Alice holds `fields` with reason="solution".
    let _: i64 = vk
        .client
        .del(format!("rt:g:{alice_hash}:Ticket:93"))
        .await
        .unwrap();
    grant(
        &vk,
        &alice,
        "Ticket:93",
        &[("read", "1"), ("update", "1"), ("solve", "1")],
    )
    .await;
    send(&mut a, json!({"v":1,"id":5,"t":"sub","room":"Ticket:93"})).await;
    assert_eq!(
        recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 5)
            .await
            .unwrap()["t"],
        "subscribed"
    );
    send(
        &mut a,
        json!({"v":1,"id":6,"t":"lock","room":"Ticket:93","scope":"fields","reason":"solution"}),
    )
    .await;
    assert_eq!(
        recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 6)
            .await
            .unwrap()["holder"]["reason"],
        "solution"
    );
    recv_matching(&mut b, Duration::from_secs(3), |m| {
        m["t"] == "lock" && m["scope"] == "fields" && m["holder"]["id"] == 81
    })
    .await
    .unwrap();

    // Downgrade 3: drop `solve` while keeping `update`.
    // `fields` lock held with `reason="solution"` MUST be released even though `update` remains.
    let _: i64 = vk
        .client
        .del(format!("rt:g:{alice_hash}:Ticket:93"))
        .await
        .unwrap();
    grant(&vk, &alice, "Ticket:93", &[("read", "1"), ("update", "1")]).await;
    let _: i64 = vk
        .client
        .publish(
            "rt:ev",
            json!({"room":"Ticket:93","by":{"id":1,"name":"Admin"},"regrant":true,"sessions":[alice_hash],"events":[]}).to_string(),
        )
        .await
        .unwrap();
    recv_matching(&mut a, Duration::from_secs(3), |m| m["t"] == "regrant")
        .await
        .unwrap();
    send(&mut a, json!({"v":1,"id":7,"t":"sub","room":"Ticket:93"})).await;
    assert_eq!(
        recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 7)
            .await
            .unwrap()["t"],
        "subscribed"
    );
    let released_solution_fields = recv_matching(&mut b, Duration::from_secs(3), |m| {
        m["t"] == "lock" && m["scope"] == "fields" && m["holder"].is_null()
    })
    .await;
    assert!(
        released_solution_fields.is_some(),
        "fields lock with reason=solution must be released when solve right is revoked despite update remaining"
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn pending_downgrade_retries_lock_and_draft_cleanup_after_transient_valkey_error() {
    use fred::prelude::*;

    let Some(vk) = valkey_with(
        &["--user", "rt-fault", "on", ">pw", "~*", "&*", "+@all"],
        None,
    )
    .await
    else {
        return eprintln!("valkey-server not found: test skipped");
    };
    let mut cfg = config(&vk);
    cfg.valkey.username = Some("rt-fault".into());
    cfg.valkey.password = Some("pw".into());
    let (srv, addr) = start(cfg).await;

    let alice = session(&vk, 83, "Alice").await;
    let bob = session(&vk, 84, "Bob").await;
    let alice_hash = glpi_realtime::auth::token_hash(&alice);
    let full = &[
        ("read", "1"),
        ("update", "1"),
        ("solve", "1"),
        ("add_followup", "1"),
        ("see_private_followup", "1"),
    ];
    grant(&vk, &alice, "Ticket:94", full).await;
    grant(&vk, &bob, "Ticket:94", full).await;

    let (mut a, _) = editor(addr, &alice, "Ticket:94").await;
    let (mut b, _) = editor(addr, &bob, "Ticket:94").await;

    // 1. Alice acquires a fields lock and writes an active followup draft.
    send(
        &mut a,
        json!({"v":1,"id":1,"t":"lock","room":"Ticket:94","scope":"fields"}),
    )
    .await;
    assert_eq!(
        recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 1)
            .await
            .unwrap()["holder"]["id"],
        83
    );
    recv_matching(&mut b, Duration::from_secs(3), |m| {
        m["t"] == "lock" && m["scope"] == "fields" && m["holder"]["id"] == 83
    })
    .await
    .unwrap();

    send(
        &mut a,
        json!({"v":1,"id":2,"t":"draft","room":"Ticket:94","kind":"followup","draft_id":"d1","html":"<p>wip</p>","private":false}),
    )
    .await;
    let info = recv_matching(&mut b, Duration::from_secs(3), |m| {
        m["t"] == "draft_info" && m["draft_id"] == "d1" && m["writer"]["id"] == 83
    })
    .await
    .expect("Bob sees Alice's active draft");
    assert_eq!(info["away"], false);

    // 2. Downgrade Alice to read-only, and inject a surgical Valkey Lua failure (`-eval -evalsha`)
    //    so `refresh_session()` and `read_grant()` succeed (updating `Joined.grant` to read-only),
    //    while `enforce_grant_downgrade()` fails transiently on both lock release and draft handoff.
    let _: i64 = vk
        .client
        .del(format!("rt:g:{alice_hash}:Ticket:94"))
        .await
        .unwrap();
    grant(&vk, &alice, "Ticket:94", &[("read", "1")]).await;
    let _: String = vk
        .client
        .custom(
            fred::cmd!("ACL"),
            vec!["SETUSER", "rt-fault", "-eval", "-evalsha"],
        )
        .await
        .unwrap();

    let _: i64 = vk
        .client
        .publish(
            "rt:ev",
            json!({"room":"Ticket:94","by":{"id":1,"name":"Admin"},"regrant":true,"sessions":[alice_hash],"events":[]}).to_string(),
        )
        .await
        .unwrap();
    recv_matching(&mut a, Duration::from_secs(3), |m| m["t"] == "regrant")
        .await
        .unwrap();
    send(&mut a, json!({"v":1,"id":3,"t":"sub","room":"Ticket:94"})).await;
    assert_eq!(
        recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 3)
            .await
            .unwrap()["t"],
        "subscribed"
    );

    // Confirm the transient failure actually left both the lock and draft pinned before recovery.
    let lock_raw: Option<String> = vk.client.get("rt:l:Ticket:94").await.unwrap();
    assert!(
        lock_raw.as_deref().is_some_and(|s| s.contains("Alice")),
        "lock should still be pinned right after transient Valkey error: {lock_raw:?}"
    );
    let draft_raw: Option<String> = vk.client.get("rt:d:Ticket:94:followup:d1").await.unwrap();
    assert!(
        draft_raw
            .as_deref()
            .is_some_and(|s| s.contains("\"handoff_open\":false")),
        "draft handoff should still be closed right after transient Valkey error: {draft_raw:?}"
    );

    // 3. Restore Valkey Lua permissions without touching Alice's grant (`old_grant == new_grant`).
    //    `Joined.pending_downgrade` must drive `retry_resync()` to release the lock and open draft
    //    handoff (`away: true`) automatically without any further client message or regrant.
    let _: String = vk
        .client
        .custom(
            fred::cmd!("ACL"),
            vec!["SETUSER", "rt-fault", "+eval", "+evalsha"],
        )
        .await
        .unwrap();

    let mut lock_released = false;
    let mut draft_opened = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    while (!lock_released || !draft_opened) && tokio::time::Instant::now() < deadline {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        let Some(m) = recv_matching(&mut b, rem, |m| {
            (m["t"] == "lock"
                && m["room"] == "Ticket:94"
                && m["scope"] == "fields"
                && m["holder"].is_null())
                || (m["t"] == "draft_info"
                    && m["room"] == "Ticket:94"
                    && m["draft_id"] == "d1"
                    && m["away"] == true)
        })
        .await
        else {
            break;
        };
        if m["t"] == "lock" {
            lock_released = true;
        } else if m["t"] == "draft_info" {
            draft_opened = true;
        }
    }
    assert!(
        lock_released && draft_opened,
        "pending_downgrade retry must release lock and open draft handoff even when old_grant == new_grant (lock_released={lock_released}, draft_opened={draft_opened})"
    );

    // 4. Bob can now acquire the fields lock without force and take over the draft immediately.
    send(
        &mut b,
        json!({"v":1,"id":4,"t":"lock","room":"Ticket:94","scope":"fields","force":false}),
    )
    .await;
    assert_eq!(
        recv_matching(&mut b, Duration::from_secs(3), |m| m["id"] == 4)
            .await
            .unwrap()["holder"]["id"],
        84
    );
    send(
        &mut b,
        json!({"v":1,"id":5,"t":"draft_take","room":"Ticket:94","kind":"followup","draft_id":"d1"}),
    )
    .await;
    let taken = recv_matching(&mut b, Duration::from_secs(3), |m| m["id"] == 5)
        .await
        .unwrap();
    assert_eq!(taken["t"], "draft");
    assert_eq!(taken["draft"]["writer"]["id"], 84);

    srv.stop().await.unwrap();
}
