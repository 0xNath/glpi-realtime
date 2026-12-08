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

const TECH: &[(&str, &str)] = &[
    ("read", "1"),
    ("add_followup", "1"),
    ("see_private_followup", "1"),
    ("solve", "1"),
];
const REQUESTER: &[(&str, &str)] = &[("read", "1"), ("add_followup", "1")];

async fn member_with_conn(addr: std::net::SocketAddr, tok: &str, room: &str) -> (Ws, String) {
    let mut ws = connect(addr, Some(ORIGIN), Some(tok)).await.unwrap();
    let hello = recv(&mut ws).await;
    let conn = hello["conn"].as_str().unwrap().to_string();
    send(&mut ws, json!({"v":1,"t":"sub","room":room})).await;
    assert_eq!(recv(&mut ws).await["t"], "subscribed");
    // Wait until subscribe() has finished presence.join and initial lock states.
    recv_matching(&mut ws, Duration::from_secs(3), |m| {
        m["t"] == "lock" && m["scope"] == "solution"
    })
    .await
    .expect("initial solution lock state");
    (ws, conn)
}

async fn member(addr: std::net::SocketAddr, tok: &str, room: &str) -> Ws {
    member_with_conn(addr, tok, room).await.0
}

async fn next_t(ws: &mut Ws, t: &str) -> Option<Value> {
    recv_matching(ws, Duration::from_secs(3), |m| m["t"] == t).await
}

async fn quiet(ws: &mut Ws, t: &str) -> bool {
    recv_matching(ws, Duration::from_millis(500), |m| m["t"] == t)
        .await
        .is_none()
}

fn write(html: &str, private: bool) -> Value {
    json!({"v":1,"t":"draft","room":"Ticket:5","kind":"followup","html":html,"private":private})
}

#[tokio::test]
async fn followers_see_the_draft_live_members_only_who_writes() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 10, "Alice").await;
    let bob = session(&vk, 11, "Bob").await;
    let reader = session(&vk, 12, "Reader").await;
    grant(&vk, &alice, "Ticket:5", TECH).await;
    grant(&vk, &bob, "Ticket:5", TECH).await;
    grant(&vk, &reader, "Ticket:5", &[("read", "1")]).await;
    let mut a = member(addr, &alice, "Ticket:5").await;
    let mut b = member(addr, &bob, "Ticket:5").await;
    let mut r = member(addr, &reader, "Ticket:5").await;

    send(&mut a, write("<p>Bonjour</p>", false)).await;
    let info = next_t(&mut b, "draft_info").await.unwrap();
    assert_eq!(info["writer"]["id"], 10);
    assert_eq!(info["away"], false);
    assert!(
        info.get("draft").is_none() && !info.to_string().contains("Bonjour"),
        "no content to members"
    );
    assert!(
        quiet(&mut r, "draft_info").await,
        "not to those who cannot add followups"
    );

    send(
        &mut b,
        json!({"v":1,"id":1,"t":"draft_watch","room":"Ticket:5","kind":"followup","on":true}),
    )
    .await;
    let d = next_t(&mut b, "draft").await.unwrap();
    assert_eq!(d["draft"]["html"], "<p>Bonjour</p>");
    assert_eq!(d["draft"]["writer"]["name"], "Alice");

    send(&mut a, write("<p>Bonjour, voici</p>", false)).await;
    assert_eq!(
        next_t(&mut b, "draft").await.unwrap()["draft"]["html"],
        "<p>Bonjour, voici</p>",
        "live"
    );

    send(
        &mut r,
        json!({"v":1,"id":2,"t":"draft_watch","room":"Ticket:5","kind":"followup","on":true}),
    )
    .await;
    assert_eq!(next_t(&mut r, "error").await.unwrap()["code"], "forbidden");

    // Bob cannot write the same shared draft while Alice does.
    send(
        &mut b,
        json!({"v":1,"id":3,"t":"draft","room":"Ticket:5","kind":"followup","html":"x"}),
    )
    .await;
    assert_eq!(next_t(&mut b, "error").await.unwrap()["code"], "locked");

    // Sent: followers and members are told it is over.
    send(
        &mut a,
        json!({"v":1,"t":"draft_end","room":"Ticket:5","kind":"followup"}),
    )
    .await;
    assert_eq!(next_t(&mut b, "draft").await.unwrap()["draft"], Value::Null);
    assert_eq!(
        next_t(&mut b, "draft_info").await.unwrap()["writer"],
        Value::Null
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn drafts_stay_with_those_who_see_private_followups() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 20, "Alice").await;
    let req = session(&vk, 21, "Requester").await;
    grant(&vk, &alice, "Ticket:5", TECH).await;
    grant(&vk, &req, "Ticket:5", REQUESTER).await;
    let mut a = member(addr, &alice, "Ticket:5").await;
    let mut q = member(addr, &req, "Ticket:5").await;

    // Not marked private yet: the box is often ticked after the text is typed, and what
    // has been sent cannot be taken back. A draft may always become private.
    send(
        &mut a,
        write("<p>interne, case pas encore cochée</p>", false),
    )
    .await;
    assert!(
        quiet(&mut q, "draft_info").await,
        "the requester does not learn about it"
    );
    send(
        &mut q,
        json!({"v":1,"id":1,"t":"draft_watch","room":"Ticket:5","kind":"followup","on":true}),
    )
    .await;
    assert_eq!(next_t(&mut q, "error").await.unwrap()["code"], "forbidden");
    send(&mut a, write("<p>interne</p>", true)).await;
    assert!(
        quiet(&mut q, "draft").await,
        "nothing reaches the requester"
    );

    // Nor do they share theirs: a technician could take it over and send it as their own,
    // and it would hold the item's shared followup draft.
    send(
        &mut q,
        json!({"v":1,"id":2,"t":"draft","room":"Ticket:5","kind":"followup","html":"<p>x</p>","private":false}),
    )
    .await;
    assert_eq!(next_t(&mut q, "error").await.unwrap()["code"], "forbidden");
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn a_draft_left_behind_can_be_taken_over() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 30, "Alice").await;
    let bob = session(&vk, 31, "Bob").await;
    grant(&vk, &alice, "Ticket:5", TECH).await;
    grant(&vk, &bob, "Ticket:5", TECH).await;
    let mut a = member(addr, &alice, "Ticket:5").await;
    let mut b = member(addr, &bob, "Ticket:5").await;
    send(&mut a, write("<p>presque fini</p>", false)).await;
    next_t(&mut b, "draft_info").await.unwrap();

    send(
        &mut b,
        json!({"v":1,"id":1,"t":"draft_take","room":"Ticket:5","kind":"followup"}),
    )
    .await;
    assert_eq!(
        next_t(&mut b, "error").await.unwrap()["code"],
        "locked",
        "Alice is still writing"
    );

    a.close(None).await.unwrap();
    let info = next_t(&mut b, "draft_info").await.unwrap();
    assert_eq!(
        (info["writer"]["id"].as_u64(), info["away"].as_bool()),
        (Some(30), Some(true)),
        "left behind"
    );

    send(
        &mut b,
        json!({"v":1,"id":2,"t":"draft_take","room":"Ticket:5","kind":"followup"}),
    )
    .await;
    let d = recv_matching(&mut b, Duration::from_secs(3), |m| m["id"] == 2)
        .await
        .unwrap();
    assert_eq!(d["t"], "draft");
    assert_eq!(
        d["draft"]["html"], "<p>presque fini</p>",
        "Bob gets the text to continue"
    );
    assert_eq!(d["draft"]["writer"]["id"], 31);

    // A newcomer is told who writes now, at subscription.
    let mut a2 = member(addr, &alice, "Ticket:5").await;
    let info = next_t(&mut a2, "draft_info").await.unwrap();
    assert_eq!(
        (info["writer"]["id"].as_u64(), info["away"].as_bool()),
        (Some(31), Some(false))
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn limits_and_rights() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 40, "Alice").await;
    let no_solve = &[
        ("read", "1"),
        ("add_followup", "1"),
        ("see_private_followup", "1"),
    ];
    grant(&vk, &alice, "Ticket:5", no_solve).await;
    let mut a = member(addr, &alice, "Ticket:5").await;
    send(
        &mut a,
        json!({"v":1,"t":"draft","room":"Ticket:5","kind":"followup","html":"x".repeat(49 * 1024)}),
    )
    .await;
    assert_eq!(next_t(&mut a, "error").await.unwrap()["code"], "too_large");
    send(
        &mut a,
        json!({"v":1,"t":"draft","room":"Ticket:5","kind":"solution","html":"x"}),
    )
    .await;
    assert_eq!(
        next_t(&mut a, "error").await.unwrap()["code"],
        "forbidden",
        "solving needs solve"
    );
    send(
        &mut a,
        json!({"v":1,"t":"draft","room":"Ticket:6","kind":"followup","html":"x"}),
    )
    .await;
    assert_eq!(
        next_t(&mut a, "error").await.unwrap()["code"],
        "forbidden",
        "not subscribed"
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn multi_drafts_cap_and_default_id_compat() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 50, "Alice").await;
    let bob = session(&vk, 51, "Bob").await;
    grant(&vk, &alice, "Ticket:5", TECH).await;
    grant(&vk, &bob, "Ticket:5", TECH).await;
    let mut a = member(addr, &alice, "Ticket:5").await;
    let mut b = member(addr, &bob, "Ticket:5").await;

    // Omitted draft_id defaults to "default"; rev increments on every write.
    send(&mut a, write("<p>v1</p>", false)).await;
    let info1 = next_t(&mut b, "draft_info").await.unwrap();
    assert_eq!(info1["draft_id"], "default");
    assert_eq!(info1["rev"], 1);
    assert!(info1.get("draft").is_none());

    send(
        &mut a,
        json!({"v":1,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"default","html":"<p>v2</p>","private":false}),
    )
    .await;
    let info2 = next_t(&mut b, "draft_info").await.unwrap();
    assert_eq!(info2["draft_id"], "default");
    assert_eq!(info2["rev"], 2);

    // Invalid draft_id is rejected with bad_request.
    send(
        &mut a,
        json!({"v":1,"id":99,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"bad:id","html":"<p>x</p>"}),
    )
    .await;
    assert_eq!(
        next_t(&mut a, "error").await.unwrap()["code"],
        "bad_request"
    );

    // Fill up to MAX_DRAFTS_PER_ROOM = 8 active drafts (1 already exists: "default").
    for i in 1..8 {
        let did = format!("d_{i}");
        send(
            &mut a,
            json!({"v":1,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":did,"html":format!("<p>{i}</p>")}),
        )
        .await;
        let info = next_t(&mut b, "draft_info").await.unwrap();
        assert_eq!(info["draft_id"], did);
        assert_eq!(info["rev"], 1);
    }

    // Updating an existing draft while at the cap still succeeds.
    send(
        &mut a,
        json!({"v":1,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"d_1","html":"<p>updated</p>"}),
    )
    .await;
    let upd = next_t(&mut b, "draft_info").await.unwrap();
    assert_eq!(upd["draft_id"], "d_1");
    assert_eq!(upd["rev"], 2);

    // 9th distinct draft exceeds the room cap.
    send(
        &mut a,
        json!({"v":1,"id":100,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"d_8","html":"<p>too many</p>"}),
    )
    .await;
    assert_eq!(
        next_t(&mut a, "error").await.unwrap()["code"],
        "too_many_drafts"
    );

    // Ending one frees a slot for a new draft.
    send(
        &mut a,
        json!({"v":1,"t":"draft_end","room":"Ticket:5","kind":"followup","draft_id":"d_7"}),
    )
    .await;
    let ended = next_t(&mut b, "draft_info").await.unwrap();
    assert_eq!(ended["draft_id"], "d_7");
    assert_eq!(ended["writer"], Value::Null);

    send(
        &mut a,
        json!({"v":1,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"d_8","html":"<p>fits now</p>"}),
    )
    .await;
    let ok = next_t(&mut b, "draft_info").await.unwrap();
    assert_eq!(ok["draft_id"], "d_8");
    assert_eq!(ok["rev"], 1);

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn meta_validation_and_roundtrip() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 60, "Alice").await;
    let bob = session(&vk, 61, "Bob").await;
    grant(&vk, &alice, "Ticket:5", TECH).await;
    grant(&vk, &bob, "Ticket:5", TECH).await;
    let mut a = member(addr, &alice, "Ticket:5").await;
    let mut b = member(addr, &bob, "Ticket:5").await;

    // Valid metadata roundtrips (including numeric string key).
    send(
        &mut a,
        json!({
            "v": 1,
            "t": "draft",
            "room": "Ticket:5",
            "kind": "followup",
            "draft_id": "m1",
            "html": "<p>with meta</p>",
            "private": true,
            "meta": {"1": "numeric-key", "requesttypes_id": "3", "pending": "1"}
        }),
    )
    .await;
    next_t(&mut b, "draft_info").await.unwrap();

    send(
        &mut b,
        json!({"v":1,"t":"draft_watch","room":"Ticket:5","kind":"followup","draft_id":"m1","on":true}),
    )
    .await;
    let d = next_t(&mut b, "draft").await.unwrap();
    assert_eq!(d["draft_id"], "m1");
    assert_eq!(d["draft"]["meta"]["1"], "numeric-key");
    assert_eq!(d["draft"]["meta"]["requesttypes_id"], "3");
    assert_eq!(d["draft"]["meta"]["pending"], "1");

    // Too many keys (> 16).
    let mut big_meta = serde_json::Map::new();
    for i in 0..17 {
        big_meta.insert(format!("k{i}"), json!("v"));
    }
    send(
        &mut a,
        json!({"v":1,"id":1,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"m1","html":"x","meta":big_meta}),
    )
    .await;
    assert_eq!(
        next_t(&mut a, "error").await.unwrap()["code"],
        "bad_request"
    );

    // Key > 64 bytes.
    let mut long_key = serde_json::Map::new();
    long_key.insert("k".repeat(65), json!("v"));
    send(
        &mut a,
        json!({"v":1,"id":2,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"m1","html":"x","meta":long_key}),
    )
    .await;
    assert_eq!(
        next_t(&mut a, "error").await.unwrap()["code"],
        "bad_request"
    );

    // Value > 256 bytes.
    send(
        &mut a,
        json!({"v":1,"id":3,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"m1","html":"x","meta":{"k": "v".repeat(257)}}),
    )
    .await;
    assert_eq!(
        next_t(&mut a, "error").await.unwrap()["code"],
        "bad_request"
    );

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn request_and_handoff_targeted_and_open() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 70, "Alice").await;
    let bob = session(&vk, 71, "Bob").await;
    let carol = session(&vk, 72, "Carol").await;
    let reader = session(&vk, 73, "Reader").await;
    grant(&vk, &alice, "Ticket:5", TECH).await;
    grant(&vk, &bob, "Ticket:5", TECH).await;
    grant(&vk, &carol, "Ticket:5", TECH).await;
    grant(&vk, &reader, "Ticket:5", &[("read", "1")]).await;
    let (mut a, _a_conn) = member_with_conn(addr, &alice, "Ticket:5").await;
    let (mut b, b_conn) = member_with_conn(addr, &bob, "Ticket:5").await;
    let (mut c, _c_conn) = member_with_conn(addr, &carol, "Ticket:5").await;
    let (mut r, r_conn) = member_with_conn(addr, &reader, "Ticket:5").await;

    send(
        &mut a,
        json!({"v":1,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"h1","html":"<p>hello</p>","private":false}),
    )
    .await;
    next_t(&mut b, "draft_info").await.unwrap();
    next_t(&mut c, "draft_info").await.unwrap();

    // Unauthorized reader cannot request hand.
    send(
        &mut r,
        json!({"v":1,"id":1,"t":"draft_request","room":"Ticket:5","kind":"followup","draft_id":"h1"}),
    )
    .await;
    assert_eq!(next_t(&mut r, "error").await.unwrap()["code"], "forbidden");

    // Bob requests the hand -> Alice receives draft_request.
    send(
        &mut b,
        json!({"v":1,"t":"draft_request","room":"Ticket:5","kind":"followup","draft_id":"h1"}),
    )
    .await;
    let req = next_t(&mut a, "draft_request").await.unwrap();
    assert_eq!(req["room"], "Ticket:5");
    assert_eq!(req["kind"], "followup");
    assert_eq!(req["draft_id"], "h1");
    assert_eq!(req["by"]["id"], 71);
    assert_eq!(req["by"]["name"], "Bob");
    assert_eq!(req["by"]["conn"], b_conn);

    // Alice cannot hand off to an unauthorized member (reader).
    send(
        &mut a,
        json!({"v":1,"id":2,"t":"draft_handoff","room":"Ticket:5","kind":"followup","draft_id":"h1","to_conn":r_conn}),
    )
    .await;
    assert_eq!(next_t(&mut a, "error").await.unwrap()["code"], "forbidden");

    // Non-writer Bob cannot hand off Alice's draft.
    send(
        &mut b,
        json!({"v":1,"id":3,"t":"draft_handoff","room":"Ticket:5","kind":"followup","draft_id":"h1"}),
    )
    .await;
    assert_eq!(next_t(&mut b, "error").await.unwrap()["code"], "locked");

    // Targeted handoff: Alice -> Bob. Bob receives draft directly, everyone gets draft_info.
    send(
        &mut a,
        json!({"v":1,"t":"draft_handoff","room":"Ticket:5","kind":"followup","draft_id":"h1","to_conn":b_conn}),
    )
    .await;
    let handed = next_t(&mut b, "draft").await.unwrap();
    assert_eq!(handed["draft_id"], "h1");
    assert_eq!(handed["draft"]["html"], "<p>hello</p>");
    assert_eq!(handed["draft"]["writer"]["id"], 71);
    assert_eq!(handed["draft"]["writer"]["conn"], b_conn);
    assert_eq!(handed["draft"]["handoff_open"], false);

    let info_c = next_t(&mut c, "draft_info").await.unwrap();
    assert_eq!(info_c["writer"]["id"], 71);
    assert_eq!(info_c["away"], false);

    // Open handoff: Bob opens it without to_conn -> away becomes true, Carol can take immediately.
    send(
        &mut b,
        json!({"v":1,"t":"draft_handoff","room":"Ticket:5","kind":"followup","draft_id":"h1"}),
    )
    .await;
    let open_info = next_t(&mut c, "draft_info").await.unwrap();
    assert_eq!(open_info["writer"]["id"], 71);
    assert_eq!(open_info["away"], true);

    send(
        &mut c,
        json!({"v":1,"id":4,"t":"draft_take","room":"Ticket:5","kind":"followup","draft_id":"h1"}),
    )
    .await;
    let taken = recv_matching(&mut c, Duration::from_secs(3), |m| m["id"] == 4)
        .await
        .unwrap();
    assert_eq!(taken["t"], "draft");
    assert_eq!(taken["draft"]["writer"]["id"], 72);
    assert_eq!(taken["draft"]["handoff_open"], false);

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn same_user_can_reclaim_or_discard_own_draft() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 80, "Alice").await;
    let bob = session(&vk, 81, "Bob").await;
    grant(&vk, &alice, "Ticket:5", TECH).await;
    grant(&vk, &bob, "Ticket:5", TECH).await;
    let mut a1 = member(addr, &alice, "Ticket:5").await;
    let mut a2 = member(addr, &alice, "Ticket:5").await;
    let mut b = member(addr, &bob, "Ticket:5").await;

    send(
        &mut a1,
        json!({"v":1,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"own1","html":"<p>tab1</p>"}),
    )
    .await;
    next_t(&mut b, "draft_info").await.unwrap();

    // Same user on a second tab can reclaim their own draft even while tab 1 is active.
    send(
        &mut a2,
        json!({"v":1,"id":10,"t":"draft_take","room":"Ticket:5","kind":"followup","draft_id":"own1"}),
    )
    .await;
    let reclaimed = recv_matching(&mut a2, Duration::from_secs(3), |m| m["id"] == 10)
        .await
        .unwrap();
    assert_eq!(reclaimed["t"], "draft");
    assert_eq!(reclaimed["draft"]["html"], "<p>tab1</p>");
    assert_eq!(reclaimed["draft"]["writer"]["id"], 80);

    // While tab 2 is active, tab 1 cannot discard it with draft_end.
    send(
        &mut a1,
        json!({"v":1,"t":"draft_end","room":"Ticket:5","kind":"followup","draft_id":"own1"}),
    )
    .await;
    // Consume the draft_info from take first, then ensure no null-writer draft_info arrives.
    let info_take = next_t(&mut b, "draft_info").await.unwrap();
    assert_eq!(info_take["writer"]["id"], 80);
    assert!(
        quiet(&mut b, "draft_info").await,
        "other active tab cannot end it"
    );

    // After tab 2 closes (F5 / closed tab), Alice's other tab can discard her own abandoned draft.
    a2.close(None).await.unwrap();
    let away_info = next_t(&mut b, "draft_info").await.unwrap();
    assert_eq!(away_info["away"], true);

    // Bob still cannot discard Alice's abandoned draft.
    send(
        &mut b,
        json!({"v":1,"t":"draft_end","room":"Ticket:5","kind":"followup","draft_id":"own1"}),
    )
    .await;
    assert!(
        quiet(&mut b, "draft_info").await,
        "another user cannot discard it"
    );

    // Alice's tab 1 discards her own abandoned draft.
    send(
        &mut a1,
        json!({"v":1,"t":"draft_end","room":"Ticket:5","kind":"followup","draft_id":"own1"}),
    )
    .await;
    let ended = next_t(&mut b, "draft_info").await.unwrap();
    assert_eq!(ended["draft_id"], "own1");
    assert_eq!(ended["writer"], Value::Null);

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn pasted_images_security_limits_and_cleanup() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 90, "Alice").await;
    let bob = session(&vk, 91, "Bob").await;
    let req = session(&vk, 92, "Requester").await;
    grant(&vk, &alice, "Ticket:5", TECH).await;
    grant(&vk, &bob, "Ticket:5", TECH).await;
    grant(&vk, &req, "Ticket:5", REQUESTER).await;
    let mut a = member(addr, &alice, "Ticket:5").await;
    let mut b = member(addr, &bob, "Ticket:5").await;
    let mut q = member(addr, &req, "Ticket:5").await;

    // Valid minimal PNG magic bytes: "\x89PNG\r\n\x1a\n\x00" -> base64 "iVBORw0KGgoA"
    let png_b64 = "iVBORw0KGgoA";
    // Valid JPEG magic bytes: [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10] -> "/9j/4AAQ"
    let jpg_b64 = "/9j/4AAQ";
    // Valid GIF89a magic bytes: "GIF89a\x01\x00\x01" -> "R0lGODlhAQAB"
    let gif_b64 = "R0lGODlhAQAB";
    // Valid WebP magic bytes: "RIFF\x10\x00\x00\x00WEBP" -> "UklGRhAAAABXRUJQ"
    let webp_b64 = "UklGRhAAAABXRUJQ";

    // SVG is strictly refused.
    send(
        &mut a,
        json!({
            "v": 1, "id": 1, "t": "draft_image_put",
            "room": "Ticket:5", "kind": "followup", "draft_id": "img1",
            "image_id": "0000000000000001",
            "mime": "image/svg+xml",
            "data": "PHN2Zz48L3N2Zz4="
        }),
    )
    .await;
    let err = recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 1)
        .await
        .unwrap();
    assert_eq!(err["code"], "bad_request");

    // SVG bytes disguised as image/png are refused by magic-byte check.
    send(
        &mut a,
        json!({
            "v": 1, "id": 2, "t": "draft_image_put",
            "room": "Ticket:5", "kind": "followup", "draft_id": "img1",
            "image_id": "0000000000000001",
            "mime": "image/png",
            "data": "PHN2Zz48L3N2Zz4="
        }),
    )
    .await;
    let err = recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 2)
        .await
        .unwrap();
    assert_eq!(err["code"], "bad_request");

    // Oversized image (> 256 KiB decoded) is refused with too_large.
    // 256 KiB + 3 bytes -> 349,532 base64 chars; start with valid PNG header.
    let huge_b64 = format!("{png_b64}{}", "A".repeat(349_520));
    send(
        &mut a,
        json!({
            "v": 1, "id": 3, "t": "draft_image_put",
            "room": "Ticket:5", "kind": "followup", "draft_id": "img1",
            "image_id": "0000000000000001",
            "mime": "image/png",
            "data": huge_b64
        }),
    )
    .await;
    let err = recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 3)
        .await
        .unwrap();
    assert_eq!(err["code"], "too_large");

    // Non-image message exceeding limits.max_message_bytes (64 KiB) is still rejected.
    send(
        &mut a,
        json!({
            "v": 1, "id": 4, "t": "draft",
            "room": "Ticket:5", "kind": "followup", "draft_id": "img1",
            "html": "x".repeat(70 * 1024)
        }),
    )
    .await;
    let err = recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 4)
        .await
        .unwrap();
    assert_eq!(err["code"], "too_large");

    // Requester without see_private_followup gets forbidden on put and get.
    send(
        &mut q,
        json!({
            "v": 1, "id": 5, "t": "draft_image_put",
            "room": "Ticket:5", "kind": "followup", "draft_id": "img1",
            "image_id": "0000000000000001",
            "mime": "image/png",
            "data": png_b64
        }),
    )
    .await;
    assert_eq!(
        recv_matching(&mut q, Duration::from_secs(3), |m| m["id"] == 5)
            .await
            .unwrap()["code"],
        "forbidden"
    );

    // Upload 8 valid images (PNG, JPEG, GIF, WebP + 4 more PNGs) before/with draft.
    let samples = [
        ("0000000000000001", "image/png", png_b64),
        ("0000000000000002", "image/jpeg", jpg_b64),
        ("0000000000000003", "image/gif", gif_b64),
        ("0000000000000004", "image/webp", webp_b64),
        ("0000000000000005", "image/png", png_b64),
        ("0000000000000006", "image/png", png_b64),
        ("0000000000000007", "image/png", png_b64),
        ("0000000000000008", "image/png", png_b64),
    ];
    for (i, (img_id, mime, data)) in samples.iter().enumerate() {
        let req_id = 10 + i as u32;
        send(
            &mut a,
            json!({
                "v": 1, "id": req_id, "t": "draft_image_put",
                "room": "Ticket:5", "kind": "followup", "draft_id": "img1",
                "image_id": img_id, "mime": mime, "data": data
            }),
        )
        .await;
        let ok = recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == req_id)
            .await
            .unwrap();
        assert_eq!(ok["t"], "draft_image_ok");
        assert_eq!(ok["image_id"], *img_id);
    }

    // 9th distinct image exceeds MAX_IMAGES_PER_DRAFT = 8.
    send(
        &mut a,
        json!({
            "v": 1, "id": 20, "t": "draft_image_put",
            "room": "Ticket:5", "kind": "followup", "draft_id": "img1",
            "image_id": "0000000000000009", "mime": "image/png", "data": png_b64
        }),
    )
    .await;
    assert_eq!(
        recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 20)
            .await
            .unwrap()["code"],
        "too_large"
    );

    // Alice creates the draft; Bob cannot upload images into Alice's draft (locked).
    send(
        &mut a,
        json!({
            "v": 1, "t": "draft",
            "room": "Ticket:5", "kind": "followup", "draft_id": "img1",
            "html": "<p><img data-glpi-rt-img=\"0000000000000001\" alt=\"image\"></p>"
        }),
    )
    .await;
    next_t(&mut b, "draft_info").await.unwrap();

    send(
        &mut b,
        json!({
            "v": 1, "id": 21, "t": "draft_image_put",
            "room": "Ticket:5", "kind": "followup", "draft_id": "img1",
            "image_id": "0000000000000001", "mime": "image/png", "data": png_b64
        }),
    )
    .await;
    assert_eq!(
        recv_matching(&mut b, Duration::from_secs(3), |m| m["id"] == 21)
            .await
            .unwrap()["code"],
        "locked"
    );

    // Bob (allowed tech) can fetch the image; requester gets forbidden.
    send(
        &mut b,
        json!({
            "v": 1, "id": 22, "t": "draft_image_get",
            "room": "Ticket:5", "kind": "followup", "draft_id": "img1",
            "image_id": "0000000000000004"
        }),
    )
    .await;
    let img = recv_matching(&mut b, Duration::from_secs(3), |m| m["id"] == 22)
        .await
        .unwrap();
    assert_eq!(img["t"], "draft_image");
    assert_eq!(img["mime"], "image/webp");
    assert_eq!(img["data"], webp_b64);

    send(
        &mut q,
        json!({
            "v": 1, "id": 23, "t": "draft_image_get",
            "room": "Ticket:5", "kind": "followup", "draft_id": "img1",
            "image_id": "0000000000000004"
        }),
    )
    .await;
    assert_eq!(
        recv_matching(&mut q, Duration::from_secs(3), |m| m["id"] == 23)
            .await
            .unwrap()["code"],
        "forbidden"
    );

    // Ending the draft cleans up all attached images in Valkey.
    send(
        &mut a,
        json!({"v":1,"t":"draft_end","room":"Ticket:5","kind":"followup","draft_id":"img1"}),
    )
    .await;
    next_t(&mut b, "draft_info").await.unwrap();

    send(
        &mut b,
        json!({
            "v": 1, "id": 24, "t": "draft_image_get",
            "room": "Ticket:5", "kind": "followup", "draft_id": "img1",
            "image_id": "0000000000000004"
        }),
    )
    .await;
    let gone = recv_matching(&mut b, Duration::from_secs(3), |m| m["id"] == 24)
        .await
        .unwrap();
    assert_eq!(gone["t"], "draft_image");
    assert_eq!(gone["mime"], Value::Null);
    assert_eq!(gone["data"], Value::Null);

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn draft_patch_applies_incrementally_and_rejects_stale_rev() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 95, "Alice").await;
    let bob = session(&vk, 96, "Bob").await;
    grant(&vk, &alice, "Ticket:5", TECH).await;
    grant(&vk, &bob, "Ticket:5", TECH).await;
    let mut a = member(addr, &alice, "Ticket:5").await;
    let mut b = member(addr, &bob, "Ticket:5").await;

    // Alice writes initial draft (rev 1) with multibyte UTF-8 characters.
    let initial = "<p>Équipe 🚀 intervention sur le commutateur principal</p>";
    send(
        &mut a,
        json!({"v":1,"id":2,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"p1","html":initial,"private":false}),
    )
    .await;
    let info1 = next_t(&mut a, "draft_info").await.unwrap();
    assert_eq!(info1["rev"], 1);
    next_t(&mut b, "draft_info").await.unwrap();

    // Bob watches Alice's draft.
    send(
        &mut b,
        json!({"v":1,"id":3,"t":"draft_watch","room":"Ticket:5","kind":"followup","draft_id":"p1","on":true}),
    )
    .await;
    let snap1 = next_t(&mut b, "draft").await.unwrap();
    assert_eq!(snap1["draft"]["html"], initial);

    // Alice sends a tiny UTF-8 incremental patch against rev 1.
    let prefix = "<p>Équipe 🚀 intervention sur le ".len();
    let suffix = "</p>".len();
    send(
        &mut a,
        json!({
            "v": 1, "id": 4, "t": "draft_patch",
            "room": "Ticket:5", "kind": "followup", "draft_id": "p1",
            "base_rev": 1, "prefix": prefix, "suffix": suffix,
            "insert": "pare-feu secondaire", "private": true
        }),
    )
    .await;
    let info2 = next_t(&mut a, "draft_info").await.unwrap();
    assert_eq!(info2["rev"], 2);
    assert_eq!(info2["private"], true);
    let snap2 = next_t(&mut b, "draft").await.unwrap();
    assert_eq!(
        snap2["draft"]["html"],
        "<p>Équipe 🚀 intervention sur le pare-feu secondaire</p>"
    );
    assert_eq!(snap2["draft"]["rev"], 2);

    // Stale base_rev (still 1) is rejected with bad_request so client can fall back to full draft.
    send(
        &mut a,
        json!({
            "v": 1, "id": 5, "t": "draft_patch",
            "room": "Ticket:5", "kind": "followup", "draft_id": "p1",
            "base_rev": 1, "prefix": 0, "suffix": 0, "insert": "x", "private": true
        }),
    )
    .await;
    let stale = recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 5)
        .await
        .unwrap();
    assert_eq!(stale["t"], "error");
    assert_eq!(stale["code"], "bad_request");

    // Bob trying to patch Alice's draft is rejected as locked.
    send(
        &mut b,
        json!({
            "v": 1, "id": 6, "t": "draft_patch",
            "room": "Ticket:5", "kind": "followup", "draft_id": "p1",
            "base_rev": 2, "prefix": 0, "suffix": 0, "insert": "hijack", "private": false
        }),
    )
    .await;
    let locked = recv_matching(&mut b, Duration::from_secs(3), |m| m["id"] == 6)
        .await
        .unwrap();
    assert_eq!(locked["t"], "error");
    assert_eq!(locked["code"], "locked");

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn regrant_and_downgrade_stop_private_draft_leak() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 97, "Alice").await;
    let bob = session(&vk, 98, "Bob").await;
    grant(&vk, &alice, "Ticket:5", TECH).await;
    grant(&vk, &bob, "Ticket:5", TECH).await;
    let mut a = member(addr, &alice, "Ticket:5").await;
    let mut b = member(addr, &bob, "Ticket:5").await;

    // Alice writes a draft and Bob starts watching it.
    send(
        &mut a,
        json!({"v":1,"id":1,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"sec1","html":"<p>initial</p>","private":true}),
    )
    .await;
    next_t(&mut a, "draft_info").await.unwrap();
    next_t(&mut b, "draft_info").await.unwrap();
    send(
        &mut b,
        json!({"v":1,"id":2,"t":"draft_watch","room":"Ticket:5","kind":"followup","draft_id":"sec1","on":true}),
    )
    .await;
    assert_eq!(
        next_t(&mut b, "draft").await.unwrap()["draft"]["html"],
        "<p>initial</p>"
    );

    // GLPI downgrades Bob's grant (removing see_private_followup) and emits a regrant for Bob.
    let bob_hash = glpi_realtime::auth::token_hash(&bob);
    let _: () = vk
        .client
        .del(format!("rt:g:{bob_hash}:Ticket:5"))
        .await
        .unwrap();
    grant(&vk, &bob, "Ticket:5", REQUESTER).await;
    let _: () = vk
        .client
        .publish(
            "rt:ev",
            json!({"room":"Ticket:5","regrant":true,"sessions":[bob_hash]}).to_string(),
        )
        .await
        .unwrap();
    assert_eq!(next_t(&mut b, "regrant").await.unwrap()["room"], "Ticket:5");

    // 1. During the regrant window, Alice edits the private draft: Bob must get NEITHER draft NOR draft_info.
    send(
        &mut a,
        json!({"v":1,"id":3,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"sec1","html":"<p>secret during regrant</p>","private":true}),
    )
    .await;
    next_t(&mut a, "draft_info").await.unwrap();
    assert!(
        recv_matching(&mut b, Duration::from_millis(400), |m| m["t"] == "draft"
            || m["t"] == "draft_info")
        .await
        .is_none(),
        "Bob must not receive private draft or draft_info while regrant is pending"
    );

    // 2. Bob resubscribes with downgraded grant (read+add_followup, no see_private_followup).
    send(&mut b, json!({"v":1,"id":4,"t":"sub","room":"Ticket:5"})).await;
    assert_eq!(
        next_t(&mut b, "subscribed").await.unwrap()["room"],
        "Ticket:5"
    );

    // Alice edits again: Bob's watcher must stay pruned and never receive private draft HTML.
    send(
        &mut a,
        json!({"v":1,"id":5,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"sec1","html":"<p>secret after downgrade</p>","private":true}),
    )
    .await;
    next_t(&mut a, "draft_info").await.unwrap();
    assert!(
        recv_matching(&mut b, Duration::from_millis(400), |m| m["t"] == "draft"
            || m["t"] == "draft_info")
        .await
        .is_none(),
        "downgraded Bob must never receive private draft updates"
    );

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn draft_image_put_is_capped_by_room_draft_slots() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 95, "Alice").await;
    grant(&vk, &alice, "Ticket:5", TECH).await;
    let mut a = member(addr, &alice, "Ticket:5").await;
    let png_b64 = "iVBORw0KGgoA";

    // Upload 1 image to each of 8 distinct draft_ids (filling MAX_DRAFTS_PER_ROOM = 8).
    for i in 0..8 {
        let id = 10 + i as u64;
        send(
            &mut a,
            json!({
                "v": 1, "id": id, "t": "draft_image_put",
                "room": "Ticket:5", "kind": "followup", "draft_id": format!("orphan_{i}"),
                "image_id": "0000000000000001", "mime": "image/png", "data": png_b64
            }),
        )
        .await;
        let ok = recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == id)
            .await
            .unwrap();
        assert_eq!(ok["t"], "draft_image_ok");
    }

    // 9th distinct draft_id must be rejected with too_many_drafts (prevents unbounded Valkey RAM DoS).
    send(
        &mut a,
        json!({
            "v": 1, "id": 99, "t": "draft_image_put",
            "room": "Ticket:5", "kind": "followup", "draft_id": "orphan_8",
            "image_id": "0000000000000001", "mime": "image/png", "data": png_b64
        }),
    )
    .await;
    let err = recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 99)
        .await
        .unwrap();
    assert_eq!(err["t"], "error");
    assert_eq!(err["code"], "too_many_drafts");
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn draft_watch_nonexistent_draft_does_not_leak_watcher() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 96, "Alice").await;
    let bob = session(&vk, 99, "Bob").await;
    grant(&vk, &alice, "Ticket:5", TECH).await;
    grant(&vk, &bob, "Ticket:5", TECH).await;
    let mut a = member(addr, &alice, "Ticket:5").await;
    let mut b = member(addr, &bob, "Ticket:5").await;

    // Bob tries to watch a draft_id that does not exist yet: receives draft:null and is NOT stored as a watcher.
    send(
        &mut b,
        json!({"v":1,"id":1,"t":"draft_watch","room":"Ticket:5","kind":"followup","draft_id":"ghost","on":true}),
    )
    .await;
    let snap = next_t(&mut b, "draft").await.unwrap();
    assert_eq!(snap["draft"], Value::Null);

    // Later Alice creates "ghost": Bob must NOT receive any unsolicited draft content frame before/after draft_info.
    send(
        &mut a,
        json!({"v":1,"id":2,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"ghost","html":"<p>later</p>"}),
    )
    .await;
    let mut saw_draft = false;
    let mut saw_info = false;
    while let Some(m) = recv_within(&mut b, Duration::from_millis(350)).await {
        if m["t"] == "draft" {
            saw_draft = true;
        }
        if m["t"] == "draft_info" {
            saw_info = true;
        }
    }
    assert!(saw_info, "Bob should still receive draft_info");
    assert!(
        !saw_draft,
        "watching a nonexistent draft must not register a persistent watcher entry"
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn pre_draft_image_reservation_is_bound_to_uploader_and_promoted_on_write() {
    let vk = valkey_or_skip!();
    let mut cfg = config(&vk);
    cfg.drafts.ttl_secs = 3600;
    let (srv, addr) = start(cfg).await;
    let alice = session(&vk, 101, "Alice").await;
    let bob = session(&vk, 102, "Bob").await;
    grant(&vk, &alice, "Ticket:5", TECH).await;
    grant(&vk, &bob, "Ticket:5", TECH).await;
    let mut a = member(addr, &alice, "Ticket:5").await;
    let mut b = member(addr, &bob, "Ticket:5").await;
    let png_b64 = "iVBORw0KGgoA";

    // Alice uploads a pasted image BEFORE sending her first `draft` frame.
    send(
        &mut a,
        json!({
            "v": 1, "id": 1, "t": "draft_image_put",
            "room": "Ticket:5", "kind": "followup", "draft_id": "pre1",
            "image_id": "0000000000000001", "mime": "image/png", "data": png_b64
        }),
    )
    .await;
    assert_eq!(
        recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 1)
            .await
            .unwrap()["t"],
        "draft_image_ok"
    );

    // Pre-draft reservation TTL must be short (<= 60 s), not full 3600 s.
    let pre_ttl: i64 = vk
        .client
        .ttl("rt:di:Ticket:5:followup:pre1:0000000000000001")
        .await
        .unwrap();
    assert!(
        (1..=60).contains(&pre_ttl),
        "pre-draft image TTL must be capped at 60 s, got {pre_ttl}"
    );

    // Bob cannot poison or hijack Alice's reserved pre-draft image slot.
    send(
        &mut b,
        json!({
            "v": 1, "id": 2, "t": "draft_image_put",
            "room": "Ticket:5", "kind": "followup", "draft_id": "pre1",
            "image_id": "0000000000000001", "mime": "image/png", "data": png_b64
        }),
    )
    .await;
    let err = recv_matching(&mut b, Duration::from_secs(3), |m| m["id"] == 2)
        .await
        .unwrap();
    assert_eq!(err["code"], "locked");

    // Bob also cannot hijack Alice's reserved pre-draft slot with a `draft` write
    // (which would otherwise promote Alice's pre-uploaded images to full 3600 s TTL).
    send(
        &mut b,
        json!({"v":1,"id":20,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"pre1","html":"<p>hijack</p>"}),
    )
    .await;
    let hijack_err = recv_matching(&mut b, Duration::from_secs(3), |m| m["id"] == 20)
        .await
        .unwrap();
    assert_eq!(hijack_err["t"], "error");
    assert_eq!(hijack_err["code"], "locked");
    let still_short_ttl: i64 = vk
        .client
        .ttl("rt:di:Ticket:5:followup:pre1:0000000000000001")
        .await
        .unwrap();
    assert!(
        (1..=60).contains(&still_short_ttl),
        "failed hijack must not promote pre-draft image TTL, got {still_short_ttl}"
    );

    // Once Alice creates the draft, her pasted image TTL is promoted to full drafts.ttl_secs (3600 s).
    send(
        &mut a,
        json!({"v":1,"id":3,"t":"draft","room":"Ticket:5","kind":"followup","draft_id":"pre1","html":"<p>with img</p>"}),
    )
    .await;
    next_t(&mut a, "draft_info").await.unwrap();
    let promoted_ttl: i64 = vk
        .client
        .ttl("rt:di:Ticket:5:followup:pre1:0000000000000001")
        .await
        .unwrap();
    assert!(
        promoted_ttl > 60,
        "draft write must promote pre-uploaded image TTL to full ttl_secs, got {promoted_ttl}"
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn stale_orphaned_images_are_purged_not_promoted_by_new_draft() {
    let vk = valkey_or_skip!();
    let mut cfg = config(&vk);
    cfg.drafts.ttl_secs = 3600;
    let (srv, addr) = start(cfg).await;
    let bob = session(&vk, 95, "Bob").await;
    grant(&vk, &bob, "Ticket:88", TECH).await;

    // Seed an orphaned pasted image left behind after an earlier draft expired (no rt:d key,
    // no `img:<bob_conn>` reservation in rt:dl:Ticket:88).
    let orphan_img_key = "rt:di:Ticket:88:followup:default:0000000000000001";
    let orphan_idx_key = "rt:dil:Ticket:88:followup:default";
    let _: () = vk
        .client
        .set(
            orphan_img_key,
            r#"{"mime":"image/png","data":"iVBORw0KGgoA"}"#,
            Some(Expiration::EX(60)),
            None,
            false,
        )
        .await
        .unwrap();
    let _: () = vk
        .client
        .hset(orphan_idx_key, ("0000000000000001", "1"))
        .await
        .unwrap();

    // Bob creates a fresh default draft without having uploaded any pre-draft images.
    let mut b = member(addr, &bob, "Ticket:88").await;
    send(
        &mut b,
        json!({"v":1,"id":1,"t":"draft","room":"Ticket:88","kind":"followup","draft_id":"default","html":"<p>clean draft</p>"}),
    )
    .await;
    next_t(&mut b, "draft_info").await.unwrap();

    let exists: i64 = vk.client.exists(orphan_img_key).await.unwrap();
    assert_eq!(
        exists, 0,
        "stale orphaned image from expired draft must be purged, not promoted to 3600s TTL"
    );
    let idx_exists: i64 = vk.client.exists(orphan_idx_key).await.unwrap();
    assert_eq!(idx_exists, 0, "stale orphaned image index must be deleted");
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn pre_draft_image_put_purges_orphaned_images_and_respects_quota() {
    let vk = valkey_or_skip!();
    let mut cfg = config(&vk);
    cfg.drafts.ttl_secs = 3600;
    let (srv, addr) = start(cfg).await;
    let bob = session(&vk, 96, "Bob").await;
    grant(&vk, &bob, "Ticket:89", TECH).await;

    // Seed 8 orphaned images (full MAX_IMAGES_PER_DRAFT) plus a lingering `slot = '1'` in rt:dl
    // as if an earlier draft expired slightly before its images and index field.
    let orphan_idx_key = "rt:dil:Ticket:89:followup:default";
    for i in 1..=8 {
        let img_id = format!("{i:016x}");
        let img_key = format!("rt:di:Ticket:89:followup:default:{img_id}");
        let _: () = vk
            .client
            .set(
                &img_key,
                r#"{"mime":"image/png","data":"iVBORw0KGgoA"}"#,
                Some(Expiration::EX(60)),
                None,
                false,
            )
            .await
            .unwrap();
        let _: () = vk.client.hset(orphan_idx_key, (img_id, "1")).await.unwrap();
    }
    let _: () = vk
        .client
        .hset("rt:dl:Ticket:89", ("followup:default", "1"))
        .await
        .unwrap();

    // Bob pastes a new pre-draft image before writing any draft text: PUT_IMAGE must purge the
    // 8 orphaned images instead of returning `too_many` or promoting them later on WRITE.
    let mut b = member(addr, &bob, "Ticket:89").await;
    let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    let fresh_id = "abcdef0123456789";
    send(
        &mut b,
        json!({
            "v": 1, "id": 1, "t": "draft_image_put",
            "room": "Ticket:89", "kind": "followup", "draft_id": "default",
            "image_id": fresh_id, "mime": "image/png", "data": png_b64
        }),
    )
    .await;
    let ok = recv_matching(&mut b, Duration::from_secs(3), |m| m["id"] == 1)
        .await
        .unwrap();
    assert_eq!(ok["t"], "draft_image_ok", "expected purge + ok, got {ok}");

    // Follow with draft write: fresh image is promoted, all 8 orphans remain gone.
    send(
        &mut b,
        json!({"v":1,"id":2,"t":"draft","room":"Ticket:89","kind":"followup","draft_id":"default","html":"<p>fresh</p>"}),
    )
    .await;
    next_t(&mut b, "draft_info").await.unwrap();

    let fresh_ttl: i64 = vk
        .client
        .ttl(format!("rt:di:Ticket:89:followup:default:{fresh_id}"))
        .await
        .unwrap();
    assert!(
        fresh_ttl > 60,
        "fresh image must be promoted, got {fresh_ttl}"
    );
    for i in 1..=8 {
        let orphan_key = format!("rt:di:Ticket:89:followup:default:{i:016x}");
        let exists: i64 = vk.client.exists(&orphan_key).await.unwrap();
        assert_eq!(exists, 0, "orphan {orphan_key} must have been purged");
    }
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn draft_updates_refresh_attached_image_ttls() {
    let vk = valkey_or_skip!();
    let mut cfg = config(&vk);
    cfg.drafts.ttl_secs = 3600;
    let (srv, addr) = start(cfg).await;
    let alice = session(&vk, 97, "Alice").await;
    grant(&vk, &alice, "Ticket:91", TECH).await;

    let mut a = member(addr, &alice, "Ticket:91").await;
    let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    let img_id = "1111222233334444";
    send(
        &mut a,
        json!({
            "v": 1, "id": 1, "t": "draft_image_put",
            "room": "Ticket:91", "kind": "followup", "draft_id": "default",
            "image_id": img_id, "mime": "image/png", "data": png_b64
        }),
    )
    .await;
    let ok = recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 1)
        .await
        .unwrap();
    assert_eq!(ok["t"], "draft_image_ok");

    send(
        &mut a,
        json!({"v":1,"id":2,"t":"draft","room":"Ticket:91","kind":"followup","html":"<p>first</p>"}),
    )
    .await;
    let info1 = next_t(&mut a, "draft_info").await.unwrap();
    let rev1 = info1["rev"].as_u64().unwrap();

    // Simulate time passing near image expiry.
    let img_key = format!("rt:di:Ticket:91:followup:default:{img_id}");
    let idx_key = "rt:dil:Ticket:91:followup:default";
    let _: bool = vk.client.expire(&img_key, 10, None).await.unwrap();
    let _: Vec<i64> = vk.client.hexpire(idx_key, 10, None, img_id).await.unwrap();

    // A subsequent draft patch must refresh BOTH the image key TTL and its index field TTL.
    send(
        &mut a,
        json!({
            "v": 1, "id": 3, "t": "draft_patch",
            "room": "Ticket:91", "kind": "followup",
            "base_rev": rev1, "prefix": 3, "suffix": 4, "insert": "second"
        }),
    )
    .await;
    recv_matching(&mut a, Duration::from_secs(3), |m| {
        m["t"] == "draft_info" && m["rev"].as_u64() == Some(rev1 + 1)
    })
    .await
    .unwrap();

    let refreshed_ttl: i64 = vk.client.ttl(&img_key).await.unwrap();
    assert!(
        refreshed_ttl > 100,
        "draft update must refresh attached image TTL, got {refreshed_ttl}"
    );
    let idx_ttls: Vec<i64> = vk
        .client
        .custom(fred::cmd!("HTTL"), vec![idx_key, "FIELDS", "1", img_id])
        .await
        .unwrap();
    assert!(
        idx_ttls[0] > 100,
        "draft update must refresh image index field TTL, got {idx_ttls:?}"
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn activity_toggle_by_writer_sends_draft_info_without_resending_draft_html() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 98, "Alice").await;
    let bob = session(&vk, 99, "Bob").await;
    grant(&vk, &alice, "Ticket:92", TECH).await;
    grant(&vk, &bob, "Ticket:92", TECH).await;

    let mut a = member(addr, &alice, "Ticket:92").await;
    let mut b = member(addr, &bob, "Ticket:92").await;

    send(
        &mut a,
        json!({"v":1,"t":"draft","room":"Ticket:92","kind":"followup","html":"<p>large html</p>"}),
    )
    .await;
    next_t(&mut b, "draft_info").await.unwrap();

    // Bob actively watches the draft.
    send(
        &mut b,
        json!({"v":1,"t":"draft_watch","room":"Ticket:92","kind":"followup","on":true}),
    )
    .await;
    let initial = next_t(&mut b, "draft").await.unwrap();
    assert_eq!(initial["draft"]["html"], "<p>large html</p>");

    // Alice switches tabs (activity=false): Bob must receive `draft_info` with `away: true`,
    // and must NOT receive a redundant full `draft` HTML frame.
    send(&mut a, json!({"v":1,"t":"activity","active":false})).await;
    let mut saw_away_info = false;
    let mut saw_redundant_draft = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        let Some(m) = recv_within(&mut b, Duration::from_millis(250)).await else {
            if saw_away_info {
                break;
            }
            continue;
        };
        if m["t"] == "draft_info" && m["away"] == true {
            saw_away_info = true;
        }
        if m["t"] == "draft" {
            saw_redundant_draft = true;
        }
    }
    assert!(saw_away_info, "bob must see away: true in draft_info");
    assert!(
        !saw_redundant_draft,
        "activity toggle must not re-broadcast full Draft HTML to watchers"
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn deliver_draft_bus_message_ignores_stale_ownership() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 100, "Alice").await;
    let bob = session(&vk, 101, "Bob").await;
    grant(&vk, &alice, "Ticket:93", TECH).await;
    grant(&vk, &bob, "Ticket:93", TECH).await;

    let mut a = member(addr, &alice, "Ticket:93").await;
    let mut b = connect(addr, Some(ORIGIN), Some(&bob)).await.unwrap();
    let b_hello = recv(&mut b).await;
    let b_conn = b_hello["conn"].as_str().unwrap().to_string();
    send(&mut b, json!({"v":1,"t":"sub","room":"Ticket:93"})).await;
    next_t(&mut b, "subscribed").await.unwrap();

    // Alice owns the draft (NOT Bob).
    send(
        &mut a,
        json!({"v":1,"t":"draft","room":"Ticket:93","kind":"followup","html":"<p>alice owns</p>"}),
    )
    .await;
    next_t(&mut b, "draft_info").await.unwrap();

    // A stale DeliverDraft bus message targeting Bob arrives after ownership belongs to Alice.
    let _: i64 = vk
        .client
        .publish(
            "rt:dc",
            json!({
                "op": "deliver_draft",
                "room": "Ticket:93",
                "kind": "followup",
                "draft_id": "default",
                "to_conn": b_conn,
                "from": "other-instance"
            })
            .to_string(),
        )
        .await
        .unwrap();

    // Bob must NOT receive a `draft` handoff frame for Alice's draft.
    let spurious = recv_matching(&mut b, Duration::from_millis(400), |m| m["t"] == "draft").await;
    assert!(
        spurious.is_none(),
        "stale DeliverDraft must not deliver another writer's draft: {spurious:?}"
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn draft_take_unwatches_taker_and_sends_single_draft_frame() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 102, "Alice").await;
    let bob = session(&vk, 103, "Bob").await;
    grant(&vk, &alice, "Ticket:94", TECH).await;
    grant(&vk, &bob, "Ticket:94", TECH).await;

    let mut a = member(addr, &alice, "Ticket:94").await;
    let mut b = member(addr, &bob, "Ticket:94").await;

    // Alice writes a draft; Bob watches it live.
    send(
        &mut a,
        json!({"v":1,"t":"draft","room":"Ticket:94","kind":"followup","html":"<p>from alice</p>"}),
    )
    .await;
    next_t(&mut b, "draft_info").await.unwrap();
    send(
        &mut b,
        json!({"v":1,"id":40,"t":"draft_watch","room":"Ticket:94","kind":"followup","on":true}),
    )
    .await;
    assert_eq!(
        next_t(&mut b, "draft").await.unwrap()["draft"]["html"],
        "<p>from alice</p>"
    );

    // Alice goes away; Bob takes over the draft he was watching.
    send(&mut a, json!({"v":1,"t":"activity","active":false})).await;
    recv_matching(&mut b, Duration::from_secs(3), |m| {
        m["t"] == "draft_info" && m["away"] == true
    })
    .await
    .expect("bob sees away: true");

    send(
        &mut b,
        json!({"v":1,"id":50,"t":"draft_take","room":"Ticket:94","kind":"followup"}),
    )
    .await;

    let mut take_drafts = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_millis(500);
    while tokio::time::Instant::now() < deadline {
        let Some(m) = recv_within(&mut b, Duration::from_millis(150)).await else {
            if !take_drafts.is_empty() {
                break;
            }
            continue;
        };
        if m["t"] == "draft" {
            take_drafts.push(m);
        }
    }
    assert_eq!(
        take_drafts.len(),
        1,
        "draft_take must unwatch taker and send exactly 1 Draft frame, got: {take_drafts:?}"
    );
    assert_eq!(take_drafts[0]["id"], 50);

    // Subsequent edits by Bob must NOT echo `ServerMsg::Draft` back to Bob via lingering watcher.
    send(
        &mut b,
        json!({"v":1,"id":51,"t":"draft","room":"Ticket:94","kind":"followup","html":"<p>bob edits</p>"}),
    )
    .await;
    let echo = recv_matching(&mut b, Duration::from_millis(400), |m| m["t"] == "draft").await;
    assert!(
        echo.is_none(),
        "new writer must not receive echoed Draft frames from lingering watcher: {echo:?}"
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn partial_right_downgrade_opens_draft_for_takeover() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 104, "Alice").await;
    let bob = session(&vk, 105, "Bob").await;
    grant(&vk, &alice, "Ticket:95", TECH).await;
    grant(&vk, &bob, "Ticket:95", TECH).await;

    let mut a = member(addr, &alice, "Ticket:95").await;
    let mut b = member(addr, &bob, "Ticket:95").await;

    // Alice (active tab) starts writing a followup draft.
    send(
        &mut a,
        json!({"v":1,"t":"draft","room":"Ticket:95","kind":"followup","html":"<p>in progress</p>"}),
    )
    .await;
    let info1 = next_t(&mut b, "draft_info").await.unwrap();
    assert_eq!(info1["away"], false);

    // Admin downgrades Alice to read-only (keeping `read`, dropping followup rights) and regrants.
    let hash = glpi_realtime::auth::token_hash(&alice);
    let _: i64 = vk
        .client
        .del(format!("rt:g:{hash}:Ticket:95"))
        .await
        .unwrap();
    grant(&vk, &alice, "Ticket:95", &[("read", "1")]).await;
    let _: i64 = vk
        .client
        .publish(
            "rt:ev",
            json!({"room":"Ticket:95","by":{"id":1,"name":"Admin"},"regrant":true,"sessions":[hash],"events":[]}).to_string(),
        )
        .await
        .unwrap();
    next_t(&mut a, "regrant").await.unwrap();

    // Alice re-subscribes with her downgraded read-only grant while staying active.
    send(&mut a, json!({"v":1,"id":60,"t":"sub","room":"Ticket:95"})).await;
    let sub_ok = recv_matching(&mut a, Duration::from_secs(3), |m| m["id"] == 60)
        .await
        .unwrap();
    assert_eq!(sub_ok["t"], "subscribed");

    // Bob must see `away: true` and be able to take over immediately despite Alice staying active.
    let away_info = recv_matching(&mut b, Duration::from_secs(3), |m| {
        m["t"] == "draft_info" && m["room"] == "Ticket:95" && m["away"] == true
    })
    .await;
    assert!(
        away_info.is_some(),
        "downgraded writer's unauthorized draft must open for handoff (away: true)"
    );
    send(
        &mut b,
        json!({"v":1,"id":61,"t":"draft_take","room":"Ticket:95","kind":"followup"}),
    )
    .await;
    let taken = recv_matching(&mut b, Duration::from_secs(3), |m| m["id"] == 61)
        .await
        .unwrap();
    assert_eq!(
        taken["t"], "draft",
        "Bob must take over downgraded draft: {taken}"
    );
    assert_eq!(taken["draft"]["html"], "<p>in progress</p>");
    srv.stop().await.unwrap();
}
