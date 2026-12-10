//! Integration tests for the virtual `"World:0"` multiplayer room and ephemeral
//! `world_move` / `world_peer` frames.

mod common;

use std::time::Duration;

use common::*;
use fred::prelude::*;
use futures_util::SinkExt;
use glpi_realtime::auth::token_hash;
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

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

const EXAMPLE_VALKEY_CONF: &str = include_str!("../../deploy/examples/valkey.conf.example");
const RT_SERVER_PASSWORD: &str = "CHANGE-ME-server";

#[tokio::test]
async fn world_sub_requires_grant_and_rejects_non_zero_world_rooms() {
    let vk = valkey_or_skip!();
    // Explicitly restrict `allowed_itemtypes` so "World" is NOT listed: "World:0" must
    // still be accepted when GLPI wrote a valid read=1 grant for it.
    let mut cfg = config(&vk);
    cfg.security.allowed_itemtypes = vec!["Ticket".into()];
    let (srv, addr) = start(cfg).await;

    let alice_tok = session(&vk, 10, "Alice").await;
    let bob_tok = session(&vk, 11, "Bob").await;
    grant(&vk, &alice_tok, "World:0", &[("read", "1")]).await;
    // Even if Valkey somehow holds a grant for World:1 or read=0 for World:0, both must fail.
    grant(&vk, &alice_tok, "World:1", &[("read", "1")]).await;
    grant(&vk, &bob_tok, "World:0", &[("read", "0")]).await;

    let mut alice = connect(addr, Some(ORIGIN), Some(&alice_tok)).await.unwrap();
    let mut bob = connect(addr, Some(ORIGIN), Some(&bob_tok)).await.unwrap();
    recv(&mut alice).await;
    recv(&mut bob).await;

    // Valid grant -> subscribed to World:0.
    send(&mut alice, json!({"v":1,"id":1,"t":"sub","room":"World:0"})).await;
    let r = recv(&mut alice).await;
    assert_eq!(
        (r["t"].as_str(), r["room"].as_str(), r["id"].as_u64()),
        (Some("subscribed"), Some("World:0"), Some(1))
    );
    assert_eq!(
        present(&recv_presence(&mut alice, "World:0").await),
        vec![10]
    );

    // No spurious lock frame on World:0.
    let spurious_lock =
        recv_matching(&mut alice, Duration::from_millis(120), |m| m["t"] == "lock").await;
    assert!(
        spurious_lock.is_none(),
        "World:0 must not send lock frames: {spurious_lock:?}"
    );

    // Non-zero World:<id> and malformed World rooms are rejected with bad_request.
    for (i, bad_room) in ["World:1", "World:42", "World:00", "World:-0"]
        .into_iter()
        .enumerate()
    {
        let id = 10 + i as u64;
        send(&mut alice, json!({"v":1,"id":id,"t":"sub","room":bad_room})).await;
        let err = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == id)
            .await
            .expect("error reply");
        assert_eq!(
            (err["t"].as_str(), err["code"].as_str()),
            (Some("error"), Some("bad_request")),
            "room {bad_room}: {err}"
        );
    }

    // Bob has read=0 -> forbidden.
    send(&mut bob, json!({"v":1,"id":20,"t":"sub","room":"World:0"})).await;
    let err = recv_matching(&mut bob, Duration::from_secs(3), |m| m["id"] == 20)
        .await
        .expect("forbidden reply");
    assert_eq!(err["code"], "forbidden");

    // Carol has no grant at all -> forbidden.
    let carol_tok = session(&vk, 12, "Carol").await;
    let mut carol = connect(addr, Some(ORIGIN), Some(&carol_tok)).await.unwrap();
    recv(&mut carol).await;
    send(
        &mut carol,
        json!({"v":1,"id":21,"t":"sub","room":"World:0"}),
    )
    .await;
    let err = recv_matching(&mut carol, Duration::from_secs(3), |m| m["id"] == 21)
        .await
        .expect("forbidden reply");
    assert_eq!(err["code"], "forbidden");

    // Editing operations are refused on World:0.
    for (i, mut req) in [
        json!({"t":"lock","room":"World:0"}),
        json!({"t":"unlock","room":"World:0"}),
        json!({"t":"compose","room":"World:0","kind":"followup"}),
        json!({"t":"draft","room":"World:0","kind":"followup","html":"<p>x</p>","private":false}),
    ]
    .into_iter()
    .enumerate()
    {
        let id = 30 + i as u64;
        req["v"] = json!(1);
        req["id"] = json!(id);
        send(&mut alice, req.clone()).await;
        let err = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == id)
            .await
            .expect("edit refusal");
        assert_eq!(err["code"], "forbidden", "{req}: {err}");
    }

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn world_move_rejected_when_not_subscribed() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;

    let alice_tok = session(&vk, 10, "Alice").await;
    grant(&vk, &alice_tok, "Ticket:1", &[("read", "1")]).await;
    grant(&vk, &alice_tok, "World:0", &[("read", "1")]).await;

    let mut alice = connect(addr, Some(ORIGIN), Some(&alice_tok)).await.unwrap();
    recv(&mut alice).await;

    // Not subscribed to anything -> forbidden.
    send(
        &mut alice,
        json!({"v":1,"id":1,"t":"world_move","x":0.0,"y":1.5,"z":0.0,"yaw":0.0}),
    )
    .await;
    let err = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == 1)
        .await
        .expect("forbidden reply");
    assert_eq!(err["code"], "forbidden");
    assert_eq!(err["message"], "not subscribed");

    // Subscribed only to Ticket:1 (not World:0) -> still forbidden.
    send(&mut alice, json!({"v":1,"t":"sub","room":"Ticket:1"})).await;
    assert_eq!(recv(&mut alice).await["t"], "subscribed");
    send(
        &mut alice,
        json!({"v":1,"id":2,"t":"world_move","x":0.0,"y":1.5,"z":0.0,"yaw":0.0}),
    )
    .await;
    let err = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == 2)
        .await
        .expect("forbidden reply");
    assert_eq!(err["code"], "forbidden");

    // Subscribe to World:0, then unsub -> move after unsub is rejected again.
    send(&mut alice, json!({"v":1,"t":"sub","room":"World:0"})).await;
    assert_eq!(recv(&mut alice).await["t"], "subscribed");
    send(&mut alice, json!({"v":1,"t":"unsub","room":"World:0"})).await;
    assert_eq!(recv(&mut alice).await["t"], "unsubscribed");

    send(
        &mut alice,
        json!({"v":1,"id":3,"t":"world_move","x":0.0,"y":1.5,"z":0.0,"yaw":0.0}),
    )
    .await;
    let err = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == 3)
        .await
        .expect("forbidden reply after unsub");
    assert_eq!(err["code"], "forbidden");

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn world_move_rejects_invalid_coords_and_emotes() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;

    let alice_tok = session(&vk, 10, "Alice").await;
    grant(&vk, &alice_tok, "World:0", &[("read", "1")]).await;
    let mut alice = connect(addr, Some(ORIGIN), Some(&alice_tok)).await.unwrap();
    recv(&mut alice).await;

    send(&mut alice, json!({"v":1,"t":"sub","room":"World:0"})).await;
    assert_eq!(recv(&mut alice).await["t"], "subscribed");

    // Raw text frames with non-JSON NaN / Infinity and overflowing f32 (1e39 -> Infinity).
    let raw_bad = [
        r#"{"v":1,"id":1,"t":"world_move","x":NaN,"y":1,"z":0,"yaw":0}"#,
        r#"{"v":1,"id":2,"t":"world_move","x":0,"y":Infinity,"z":0,"yaw":0}"#,
        r#"{"v":1,"id":3,"t":"world_move","x":1e39,"y":1,"z":0,"yaw":0}"#,
        r#"{"v":1,"id":4,"t":"world_move","x":0,"y":1,"z":-1e39,"yaw":0}"#,
        r#"{"v":1,"id":5,"t":"world_move","x":0,"y":1,"z":0,"yaw":1e39}"#,
    ];
    for raw in raw_bad {
        alice.send(Message::Text(raw.into())).await.unwrap();
        let err = recv(&mut alice).await;
        assert_eq!(err["t"], "error", "raw {raw}: {err}");
        assert_eq!(err["code"], "bad_request", "raw {raw}: {err}");
    }

    // Out-of-bounds coordinates and invalid emotes.
    let invalid_cases = [
        json!({"v":1,"id":10,"t":"world_move","x":64.1,"y":1.0,"z":0.0,"yaw":0.0}),
        json!({"v":1,"id":11,"t":"world_move","x":-64.1,"y":1.0,"z":0.0,"yaw":0.0}),
        json!({"v":1,"id":12,"t":"world_move","x":0.0,"y":-0.1,"z":0.0,"yaw":0.0}),
        json!({"v":1,"id":13,"t":"world_move","x":0.0,"y":16.1,"z":0.0,"yaw":0.0}),
        json!({"v":1,"id":14,"t":"world_move","x":0.0,"y":1.0,"z":64.5,"yaw":0.0}),
        json!({"v":1,"id":15,"t":"world_move","x":0.0,"y":1.0,"z":-64.5,"yaw":0.0}),
        json!({"v":1,"id":16,"t":"world_move","x":0.0,"y":1.0,"z":0.0,"yaw":0.0,"emote":"dance"}),
        json!({"v":1,"id":17,"t":"world_move","x":0.0,"y":1.0,"z":0.0,"yaw":0.0,"emote":""}),
        json!({"v":1,"id":18,"t":"world_move","x":0.0,"y":1.0,"z":0.0,"yaw":0.0,"emote":"WAVE"}),
    ];
    for req in invalid_cases {
        let id = req["id"].as_u64().unwrap();
        send(&mut alice, req.clone()).await;
        let err = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == id)
            .await
            .unwrap_or_else(|| panic!("no error for {req}"));
        assert_eq!(err["t"], "error", "{req}: {err}");
        assert_eq!(err["code"], "bad_request", "{req}: {err}");
    }

    // Connection remains healthy after validation errors.
    send(&mut alice, json!({"v":1,"id":99,"t":"ping"})).await;
    let pong = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == 99)
        .await
        .expect("pong");
    assert_eq!(pong["t"], "pong");

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn world_move_broadcasts_world_peer_to_other_subscribers_only() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;

    let alice_tok = session(&vk, 10, "Alice").await;
    let bob_tok = session(&vk, 11, "Bob").await;
    let carol_tok = session(&vk, 12, "Carol").await;
    let dave_tok = session(&vk, 13, "Dave").await;

    // Attach a GLPI avatar to Alice's session to verify world_peer carries it.
    let _: () = vk
        .client
        .hset(
            format!("rt:s:{}", token_hash(&alice_tok)),
            (
                "avatar",
                r##"{"picture":"","initials":"AL","color":"#5a7f9e","fg":"#fff"}"##,
            ),
        )
        .await
        .unwrap();

    grant(&vk, &alice_tok, "World:0", &[("read", "1")]).await;
    grant(&vk, &bob_tok, "World:0", &[("read", "1")]).await;
    grant(&vk, &carol_tok, "World:0", &[("read", "1")]).await;
    grant(&vk, &dave_tok, "Ticket:1", &[("read", "1")]).await;

    let mut alice = connect(addr, Some(ORIGIN), Some(&alice_tok)).await.unwrap();
    let mut bob = connect(addr, Some(ORIGIN), Some(&bob_tok)).await.unwrap();
    let mut carol = connect(addr, Some(ORIGIN), Some(&carol_tok)).await.unwrap();
    let mut dave = connect(addr, Some(ORIGIN), Some(&dave_tok)).await.unwrap();

    let alice_conn = recv(&mut alice).await["conn"].as_str().unwrap().to_string();
    recv(&mut bob).await;
    recv(&mut carol).await;
    recv(&mut dave).await;

    for ws in [&mut alice, &mut bob, &mut carol] {
        send(ws, json!({"v":1,"t":"sub","room":"World:0"})).await;
        assert_eq!(recv(ws).await["t"], "subscribed");
    }
    send(&mut dave, json!({"v":1,"t":"sub","room":"Ticket:1"})).await;
    assert_eq!(recv(&mut dave).await["t"], "subscribed");

    // Alice sends a valid move with an emote.
    send(
        &mut alice,
        json!({"v":1,"t":"world_move","x":1.5,"y":1.75,"z":-3.25,"yaw":0.75,"emote":"wave"}),
    )
    .await;

    // Both Bob and Carol receive the exact world_peer frame.
    for peer in [&mut bob, &mut carol] {
        let msg = recv_matching(peer, Duration::from_secs(3), |m| m["t"] == "world_peer")
            .await
            .expect("peer receives world_peer");
        assert_eq!(msg["v"], 1);
        assert_eq!(msg["conn"], alice_conn);
        assert_eq!(msg["user"]["id"], 10);
        assert_eq!(msg["user"]["name"], "Alice");
        assert_eq!(msg["user"]["avatar"]["initials"], "AL");
        assert_eq!(msg["user"]["avatar"]["color"], "#5a7f9e");
        assert_eq!(msg["x"], 1.5);
        assert_eq!(msg["y"], 1.75);
        assert_eq!(msg["z"], -3.25);
        assert_eq!(msg["yaw"], 0.75);
        assert_eq!(msg["emote"], "wave");
    }

    // Alice never gets echoed her own move; Dave (not in World:0) never gets it either.
    assert!(
        recv_matching(&mut alice, Duration::from_millis(120), |m| m["t"]
            == "world_peer")
        .await
        .is_none(),
        "sender must not receive own world_peer echo"
    );
    assert!(
        recv_matching(&mut dave, Duration::from_millis(120), |m| m["t"]
            == "world_peer")
        .await
        .is_none(),
        "non-subscriber must not receive world_peer"
    );

    // Wait past the 50 ms throttle and send boundary coords without emote.
    tokio::time::sleep(Duration::from_millis(60)).await;
    send(
        &mut alice,
        json!({"v":1,"t":"world_move","x":-64.0,"y":16.0,"z":64.0,"yaw":-3.5}),
    )
    .await;
    let msg = recv_matching(&mut bob, Duration::from_secs(3), |m| {
        m["t"] == "world_peer" && m["x"] == -64.0
    })
    .await
    .expect("bob receives second move");
    assert_eq!(msg["y"], 16.0);
    assert_eq!(msg["z"], 64.0);
    assert_eq!(msg["yaw"], -3.5);
    assert!(
        msg.get("emote").is_none(),
        "emote must be omitted when absent: {msg}"
    );

    // Purely ephemeral: no world position keys exist in Valkey.
    let world_keys: Vec<String> = vk
        .client
        .custom(fred::cmd!("KEYS"), vec!["*world*"])
        .await
        .unwrap();
    assert!(
        world_keys.is_empty(),
        "world_move must not persist keys in Valkey: {world_keys:?}"
    );

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn world_move_rate_limit_throttles_flood_without_breaking_normal_moves() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;

    let alice_tok = session(&vk, 10, "Alice").await;
    let bob_tok = session(&vk, 11, "Bob").await;
    grant(&vk, &alice_tok, "World:0", &[("read", "1")]).await;
    grant(&vk, &bob_tok, "World:0", &[("read", "1")]).await;

    let mut alice = connect(addr, Some(ORIGIN), Some(&alice_tok)).await.unwrap();
    let mut bob = connect(addr, Some(ORIGIN), Some(&bob_tok)).await.unwrap();
    recv(&mut alice).await;
    recv(&mut bob).await;

    for ws in [&mut alice, &mut bob] {
        send(ws, json!({"v":1,"t":"sub","room":"World:0"})).await;
        assert_eq!(recv(ws).await["t"], "subscribed");
    }

    // Burst 15 moves in a tight loop (well inside default burst=40, all within < 50 ms).
    for i in 0..15 {
        send(
            &mut alice,
            json!({"v":1,"t":"world_move","x":i as f32,"y":1.0,"z":0.0,"yaw":0.0}),
        )
        .await;
    }

    // Bob receives the first move, and excess rapid moves within the 50 ms window are dropped.
    let first = recv_matching(&mut bob, Duration::from_secs(3), |m| m["t"] == "world_peer")
        .await
        .expect("bob receives first move");
    assert_eq!(first["x"], 0.0);

    let mut extra = Vec::new();
    while let Some(m) = recv_matching(&mut bob, Duration::from_millis(80), |m| {
        m["t"] == "world_peer"
    })
    .await
    {
        extra.push(m);
    }
    assert!(
        extra.len() < 4,
        "burst of 15 moves must be throttled by 50 ms interval, received {} extra: {extra:?}",
        extra.len()
    );

    // Alice stays connected with zero errors and normal moves after >= 50 ms succeed cleanly.
    tokio::time::sleep(Duration::from_millis(60)).await;
    send(
        &mut alice,
        json!({"v":1,"t":"world_move","x":42.0,"y":2.0,"z":-5.0,"yaw":1.25,"emote":"celebrate"}),
    )
    .await;
    let normal = recv_matching(&mut bob, Duration::from_secs(3), |m| {
        m["t"] == "world_peer" && m["x"] == 42.0
    })
    .await
    .expect("normal move after cooldown must be broadcast");
    assert_eq!(normal["emote"], "celebrate");

    send(&mut alice, json!({"v":1,"id":77,"t":"ping"})).await;
    let pong = recv_matching(&mut alice, Duration::from_secs(3), |m| {
        m["id"] == 77 || m["t"] == "error"
    })
    .await
    .expect("alice still healthy");
    assert_eq!(
        pong["t"], "pong",
        "throttled moves must not send errors: {pong}"
    );

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn world_move_flood_still_hits_inbound_rate_limit_and_policy_close() {
    let vk = valkey_or_skip!();
    let mut cfg = config(&vk);
    cfg.limits.messages_per_second = 2;
    cfg.limits.burst = 3;
    cfg.limits.max_violations = 2;
    let (srv, addr) = start(cfg).await;

    let rogue_tok = session(&vk, 20, "Rogue").await;
    grant(&vk, &rogue_tok, "World:0", &[("read", "1")]).await;

    let mut rogue = connect(addr, Some(ORIGIN), Some(&rogue_tok)).await.unwrap();
    recv(&mut rogue).await;
    send(&mut rogue, json!({"v":1,"t":"sub","room":"World:0"})).await;
    assert_eq!(recv(&mut rogue).await["t"], "subscribed");

    for i in 0..12 {
        let _ = rogue
            .send(Message::Text(
                json!({"v":1,"t":"world_move","x":i as f32,"y":1.0,"z":0.0,"yaw":0.0})
                    .to_string()
                    .into(),
            ))
            .await;
    }

    let mut seen = Vec::new();
    while let Some(m) = recv_within(&mut rogue, Duration::from_secs(2)).await {
        if let Some(code) = m["code"].as_str() {
            seen.push(code.to_string());
        } else if let Some(reason) = m["reason"].as_str() {
            seen.push(reason.to_string());
        }
    }
    assert!(
        seen.contains(&"rate_limited".to_string()) && seen.contains(&"policy".to_string()),
        "rogue world_move flood must trip global rate_limited and policy close: {seen:?}"
    );

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn world_presence_updates_on_join_unsub_and_disconnect() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;

    let alice_tok = session(&vk, 10, "Alice").await;
    let bob_tok = session(&vk, 11, "Bob").await;
    let carol_tok = session(&vk, 12, "Carol").await;
    for tok in [&alice_tok, &bob_tok, &carol_tok] {
        grant(&vk, tok, "World:0", &[("read", "1")]).await;
    }

    let mut alice = connect(addr, Some(ORIGIN), Some(&alice_tok)).await.unwrap();
    let mut bob = connect(addr, Some(ORIGIN), Some(&bob_tok)).await.unwrap();
    let mut carol = connect(addr, Some(ORIGIN), Some(&carol_tok)).await.unwrap();
    recv(&mut alice).await;
    recv(&mut bob).await;
    recv(&mut carol).await;

    send(&mut alice, json!({"v":1,"t":"sub","room":"World:0"})).await;
    assert_eq!(recv(&mut alice).await["t"], "subscribed");
    assert_eq!(
        present(&recv_presence(&mut alice, "World:0").await),
        vec![10]
    );

    send(&mut bob, json!({"v":1,"t":"sub","room":"World:0"})).await;
    assert_eq!(recv(&mut bob).await["t"], "subscribed");
    let p = recv_matching(&mut alice, Duration::from_secs(3), |m| {
        m["t"] == "presence" && m["room"] == "World:0" && present(m).len() == 2
    })
    .await
    .expect("alice sees bob join World:0");
    assert_eq!(present(&p), vec![10, 11]);

    send(&mut carol, json!({"v":1,"t":"sub","room":"World:0"})).await;
    assert_eq!(recv(&mut carol).await["t"], "subscribed");
    let p = recv_matching(&mut alice, Duration::from_secs(3), |m| {
        m["t"] == "presence" && m["room"] == "World:0" && present(m).len() == 3
    })
    .await
    .expect("alice sees carol join World:0");
    assert_eq!(present(&p), vec![10, 11, 12]);

    // Unsub removes Carol from World:0 presence.
    send(&mut carol, json!({"v":1,"t":"unsub","room":"World:0"})).await;
    assert_eq!(recv(&mut carol).await["t"], "unsubscribed");
    let p = recv_matching(&mut alice, Duration::from_secs(3), |m| {
        m["t"] == "presence" && m["room"] == "World:0" && !present(m).contains(&12)
    })
    .await
    .expect("alice sees carol unsub from World:0");
    assert_eq!(present(&p), vec![10, 11]);

    // Disconnect removes Bob from World:0 presence.
    drop(bob);
    let p = recv_matching(&mut alice, Duration::from_secs(3), |m| {
        m["t"] == "presence" && m["room"] == "World:0" && present(m) == vec![10]
    })
    .await
    .expect("alice sees bob disconnect from World:0");
    assert_eq!(present(&p), vec![10]);

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn world_peer_respects_anon_view() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;

    let alice_tok = session(&vk, 10, "Alice Real").await;
    let viewer_tok = session(&vk, 11, "Viewer").await;
    let _: () = vk
        .client
        .hset(
            format!("rt:s:{}", token_hash(&alice_tok)),
            (
                "anon",
                r##"{"name":"Support Agent","avatar":{"picture":"","initials":"SA","color":"#123456","fg":"#fff"}}"##,
            ),
        )
        .await
        .unwrap();
    let _: () = vk
        .client
        .hset(
            format!("rt:s:{}", token_hash(&viewer_tok)),
            ("anon_view", "1"),
        )
        .await
        .unwrap();
    grant(&vk, &alice_tok, "World:0", &[("read", "1")]).await;
    grant(&vk, &viewer_tok, "World:0", &[("read", "1")]).await;

    let mut alice = connect(addr, Some(ORIGIN), Some(&alice_tok)).await.unwrap();
    let mut viewer = connect(addr, Some(ORIGIN), Some(&viewer_tok))
        .await
        .unwrap();
    recv(&mut alice).await;
    recv(&mut viewer).await;

    for ws in [&mut alice, &mut viewer] {
        send(ws, json!({"v":1,"t":"sub","room":"World:0"})).await;
        assert_eq!(recv(ws).await["t"], "subscribed");
    }

    send(
        &mut alice,
        json!({"v":1,"t":"world_move","x":2.0,"y":1.5,"z":3.0,"yaw":0.5}),
    )
    .await;
    let peer = recv_matching(&mut viewer, Duration::from_secs(3), |m| {
        m["t"] == "world_peer"
    })
    .await
    .expect("viewer receives anonymized world_peer");
    assert_eq!(peer["user"]["name"], "Support Agent");
    assert_eq!(peer["user"]["avatar"]["initials"], "SA");
    assert!(
        peer["user"].get("anon").is_none(),
        "raw anon descriptor must never leak: {peer}"
    );

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn world_works_under_example_valkey_acl() {
    let mut users = Vec::new();
    for line in EXAMPLE_VALKEY_CONF
        .lines()
        .filter(|l| l.starts_with("user rt-"))
    {
        users.push("--user".to_string());
        users.extend(line.split_whitespace().skip(1).map(String::from));
    }
    let user_args: Vec<&str> = users.iter().map(String::as_str).collect();
    let Some(vk) = valkey_with(&user_args, None).await else {
        return eprintln!("valkey-server not found: test skipped");
    };
    let mut cfg = config(&vk);
    cfg.valkey.username = Some("rt-server".into());
    cfg.valkey.password = Some(RT_SERVER_PASSWORD.into());
    let (srv, addr) = start(cfg).await;

    let alice_tok = session(&vk, 10, "Alice").await;
    let bob_tok = session(&vk, 11, "Bob").await;
    grant(&vk, &alice_tok, "World:0", &[("read", "1")]).await;
    grant(&vk, &bob_tok, "World:0", &[("read", "1")]).await;

    let mut alice = connect(addr, Some(ORIGIN), Some(&alice_tok)).await.unwrap();
    let mut bob = connect(addr, Some(ORIGIN), Some(&bob_tok)).await.unwrap();
    recv(&mut alice).await;
    recv(&mut bob).await;

    send(&mut alice, json!({"v":1,"t":"sub","room":"World:0"})).await;
    assert_eq!(recv(&mut alice).await["t"], "subscribed");
    send(&mut bob, json!({"v":1,"t":"sub","room":"World:0"})).await;
    assert_eq!(recv(&mut bob).await["t"], "subscribed");

    let p: Value = recv_matching(&mut alice, Duration::from_secs(3), |m| {
        m["t"] == "presence" && m["room"] == "World:0" && present(m) == vec![10, 11]
    })
    .await
    .expect("presence under rt-server ACL");
    assert_eq!(present(&p), vec![10, 11]);

    send(
        &mut alice,
        json!({"v":1,"t":"world_move","x":3.0,"y":1.5,"z":-2.0,"yaw":1.0,"emote":"alert"}),
    )
    .await;
    let peer = recv_matching(&mut bob, Duration::from_secs(3), |m| m["t"] == "world_peer")
        .await
        .expect("world_peer under rt-server ACL");
    assert_eq!(peer["user"]["id"], 10);
    assert_eq!(peer["emote"], "alert");

    send(&mut bob, json!({"v":1,"t":"unsub","room":"World:0"})).await;
    assert_eq!(recv(&mut bob).await["t"], "unsubscribed");
    recv_matching(&mut alice, Duration::from_secs(3), |m| {
        m["t"] == "presence" && m["room"] == "World:0" && present(m) == vec![10]
    })
    .await
    .expect("presence cleanup under rt-server ACL");

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn world_game_relays_to_other_world_subscribers_only() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;

    let alice_tok = session(&vk, 10, "Alice").await;
    let bob_tok = session(&vk, 11, "Bob").await;
    let carol_tok = session(&vk, 12, "Carol").await;
    grant(&vk, &alice_tok, "World:0", &[("read", "1")]).await;
    grant(&vk, &bob_tok, "World:0", &[("read", "1")]).await;
    grant(&vk, &carol_tok, "Ticket:1", &[("read", "1")]).await;

    let mut alice = connect(addr, Some(ORIGIN), Some(&alice_tok)).await.unwrap();
    let mut bob = connect(addr, Some(ORIGIN), Some(&bob_tok)).await.unwrap();
    let mut carol = connect(addr, Some(ORIGIN), Some(&carol_tok)).await.unwrap();
    let alice_conn = recv(&mut alice).await["conn"].as_str().unwrap().to_string();
    let bob_conn = recv(&mut bob).await["conn"].as_str().unwrap().to_string();
    recv(&mut carol).await;

    for ws in [&mut alice, &mut bob] {
        send(ws, json!({"v":1,"t":"sub","room":"World:0"})).await;
        assert_eq!(recv(ws).await["t"], "subscribed");
    }
    send(&mut carol, json!({"v":1,"t":"sub","room":"Ticket:1"})).await;
    assert_eq!(recv(&mut carol).await["t"], "subscribed");

    // Alice -> Bob, exact frame.
    send(
        &mut alice,
        json!({"v":1,"t":"world_game","m":"0a1b","k":"ready","a":[1,-2,3,4]}),
    )
    .await;
    let msg = recv_matching(&mut bob, Duration::from_secs(3), |m| {
        m["t"] == "world_game_peer"
    })
    .await
    .expect("bob receives world_game_peer");
    assert_eq!(
        msg,
        json!({
            "v": 1,
            "t": "world_game_peer",
            "conn": alice_conn,
            "user": {"id": 10, "name": "Alice"},
            "m": "0a1b",
            "k": "ready",
            "a": [1, -2, 3, 4],
        })
    );

    // Bob -> Alice.
    send(
        &mut bob,
        json!({"v":1,"t":"world_game","m":"0a1b","k":"seat","a":[2]}),
    )
    .await;
    let msg = recv_matching(&mut alice, Duration::from_secs(3), |m| {
        m["t"] == "world_game_peer"
    })
    .await
    .expect("alice receives world_game_peer");
    assert_eq!(msg["conn"], bob_conn.as_str());
    assert_eq!(msg["user"]["id"], 11);
    assert_eq!(msg["k"], "seat");
    assert_eq!(msg["a"], json!([2]));

    // Throttle: a token bucket (burst 3, one token per 100 ms). After a rest, a burst of 3
    // goes through, the 4th within the window is dropped silently; one more token 100 ms
    // later lets the next frame through.
    tokio::time::sleep(Duration::from_millis(400)).await;
    for n in 1..=4 {
        send(
            &mut alice,
            json!({"v":1,"t":"world_game","m":"ff","k":"answer","a":[n]}),
        )
        .await;
    }
    tokio::time::sleep(Duration::from_millis(130)).await;
    send(
        &mut alice,
        json!({"v":1,"t":"world_game","m":"ff","k":"answer","a":[5]}),
    )
    .await;
    let mut got = Vec::new();
    while let Some(m) = recv_matching(&mut bob, Duration::from_millis(300), |m| {
        m["t"] == "world_game_peer"
    })
    .await
    {
        got.push(m["a"][0].as_i64().unwrap());
    }
    assert_eq!(
        got,
        vec![1, 2, 3, 5],
        "a burst of 3 passes, the 4th within the window is dropped, a refilled token passes"
    );

    // Invalid events are refused with bad_request.
    for (i, bad) in [
        json!({"m":"ABC","k":"tag","a":[]}),
        json!({"m":"0123456789abcdef0","k":"tag","a":[]}),
        json!({"m":"a","k":"dance","a":[]}),
        json!({"m":"a","k":"tag","a":[1,2,3,4,5]}),
        json!({"m":"a","k":"tag","a":[1_000_001]}),
    ]
    .into_iter()
    .enumerate()
    {
        let id = 40 + i as u64;
        let mut req = bad.clone();
        req["v"] = json!(1);
        req["id"] = json!(id);
        req["t"] = json!("world_game");
        send(&mut alice, req).await;
        let err = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == id)
            .await
            .expect("bad_request reply");
        assert_eq!(
            (err["code"].as_str(), err["message"].as_str()),
            (Some("bad_request"), Some("invalid game event")),
            "{bad}: {err}"
        );
    }

    // Carol (outside World:0) and the senders themselves never saw a game frame.
    assert!(
        recv_matching(&mut carol, Duration::from_millis(200), |m| m["t"]
            == "world_game_peer")
        .await
        .is_none(),
        "non-subscriber must not receive world_game_peer"
    );
    assert!(
        recv_matching(&mut alice, Duration::from_millis(100), |m| m["t"]
            == "world_game_peer")
        .await
        .is_none(),
        "sender must not receive its own world_game_peer"
    );

    // Ephemeral: nothing stored in Valkey.
    let game_keys: Vec<String> = vk
        .client
        .custom(fred::cmd!("KEYS"), vec!["*game*"])
        .await
        .unwrap();
    assert!(
        game_keys.is_empty(),
        "world_game must not persist: {game_keys:?}"
    );

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn world_game_rejected_when_not_subscribed() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;

    let alice_tok = session(&vk, 10, "Alice").await;
    grant(&vk, &alice_tok, "Ticket:1", &[("read", "1")]).await;
    let mut alice = connect(addr, Some(ORIGIN), Some(&alice_tok)).await.unwrap();
    recv(&mut alice).await;
    send(&mut alice, json!({"v":1,"t":"sub","room":"Ticket:1"})).await;
    assert_eq!(recv(&mut alice).await["t"], "subscribed");

    send(
        &mut alice,
        json!({"v":1,"id":1,"t":"world_game","m":"a","k":"ready","a":[]}),
    )
    .await;
    let err = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == 1)
        .await
        .expect("forbidden reply");
    assert_eq!(err["code"], "forbidden");
    assert_eq!(err["message"], "not subscribed");

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn world_game_peer_respects_anon_view() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;

    let alice_tok = session(&vk, 10, "Alice Real").await;
    let viewer_tok = session(&vk, 11, "Viewer").await;
    let _: () = vk
        .client
        .hset(
            format!("rt:s:{}", token_hash(&alice_tok)),
            (
                "anon",
                r##"{"name":"Support Agent","avatar":{"picture":"","initials":"SA","color":"#123456","fg":"#fff"}}"##,
            ),
        )
        .await
        .unwrap();
    let _: () = vk
        .client
        .hset(
            format!("rt:s:{}", token_hash(&viewer_tok)),
            ("anon_view", "1"),
        )
        .await
        .unwrap();
    grant(&vk, &alice_tok, "World:0", &[("read", "1")]).await;
    grant(&vk, &viewer_tok, "World:0", &[("read", "1")]).await;

    let mut alice = connect(addr, Some(ORIGIN), Some(&alice_tok)).await.unwrap();
    let mut viewer = connect(addr, Some(ORIGIN), Some(&viewer_tok))
        .await
        .unwrap();
    recv(&mut alice).await;
    recv(&mut viewer).await;
    for ws in [&mut alice, &mut viewer] {
        send(ws, json!({"v":1,"t":"sub","room":"World:0"})).await;
        assert_eq!(recv(ws).await["t"], "subscribed");
    }

    send(
        &mut alice,
        json!({"v":1,"t":"world_game","m":"7","k":"verdict","a":[1]}),
    )
    .await;
    let peer = recv_matching(&mut viewer, Duration::from_secs(3), |m| {
        m["t"] == "world_game_peer"
    })
    .await
    .expect("viewer receives anonymized world_game_peer");
    assert_eq!(peer["user"]["name"], "Support Agent");
    assert_eq!(peer["user"]["avatar"]["initials"], "SA");
    assert!(
        !peer.to_string().contains("Alice Real"),
        "real name must not leak: {peer}"
    );

    srv.stop().await.unwrap();
}
