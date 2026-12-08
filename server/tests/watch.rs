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
async fn a_list_follows_presence_without_being_in_it() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let alice = session(&vk, 10, "Alice").await;
    let bob = session(&vk, 11, "Bob").await;
    let carol = session(&vk, 12, "Carol").await;
    for (t, rooms) in [
        (&alice, &["Ticket:5", "Ticket:6"][..]),
        (&bob, &["Ticket:5"][..]),
        (&carol, &["Ticket:5"][..]),
    ] {
        for r in rooms {
            grant(&vk, t, r, &[("read", "1")]).await;
        }
    }
    let mut a = on_item(addr, &alice, "Ticket:5").await;
    recv_presence(&mut a, "Ticket:5").await;

    let mut b = connect(addr, Some(ORIGIN), Some(&bob)).await.unwrap();
    recv(&mut b).await;
    send(
        &mut b,
        json!({"v":1,"id":1,"t":"watch","rooms":["Ticket:5","Ticket:6","Ticket:5","Computer:1"]}),
    )
    .await;
    let w = recv(&mut b).await;
    assert_eq!(
        w,
        json!({"v":1,"id":1,"t":"watching","rooms":["Ticket:5"]}),
        "only items Bob may read"
    );
    assert_eq!(
        present(&recv_presence(&mut b, "Ticket:5").await),
        [10],
        "Bob sees Alice, and is not in the list"
    );
    let changed = recv_matching(&mut a, Duration::from_millis(700), |m| m["t"] == "presence").await;
    assert!(
        changed.is_none(),
        "Alice's list does not change: Bob is not on the ticket"
    );

    let _c = on_item(addr, &carol, "Ticket:5").await;
    assert_eq!(
        present(&recv_presence(&mut b, "Ticket:5").await),
        [10, 12],
        "updates follow"
    );

    send(&mut b, json!({"v":1,"id":2,"t":"watch","rooms":[]})).await;
    assert_eq!(recv(&mut b).await["rooms"], json!([]));
    a.close(None).await.unwrap();
    let more = recv_matching(&mut b, Duration::from_millis(700), |m| m["t"] == "presence").await;
    assert!(more.is_none(), "no more updates once unwatched");
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn watched_items_are_capped() {
    let vk = valkey_or_skip!();
    let mut cfg = config(&vk);
    cfg.limits.max_watched_rooms = 2;
    let (srv, addr) = start(cfg).await;
    let bob = session(&vk, 21, "Bob").await;
    for r in ["Ticket:1", "Ticket:2", "Ticket:3"] {
        grant(&vk, &bob, r, &[("read", "1")]).await;
    }
    let mut b = connect(addr, Some(ORIGIN), Some(&bob)).await.unwrap();
    recv(&mut b).await;
    send(
        &mut b,
        json!({"v":1,"id":1,"t":"watch","rooms":["Ticket:1","Ticket:2","Ticket:3"]}),
    )
    .await;
    assert_eq!(recv(&mut b).await["rooms"], json!(["Ticket:1", "Ticket:2"]));
    srv.stop().await.unwrap();
}

/// Publishes as the plugin does (the first publication waits until the server listens).
async fn publish(vk: &Valkey, batch: Value) {
    for _ in 0..100 {
        let n: i64 = vk.client.publish("rt:ev", batch.to_string()).await.unwrap();
        if n > 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("nobody listens on rt:ev");
}

async fn next_non_presence(ws: &mut Ws) -> Option<Value> {
    recv_matching(ws, Duration::from_millis(700), |m| m["t"] != "presence").await
}

#[tokio::test]
async fn a_list_is_told_its_items_changed_and_nothing_more() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let bob = session(&vk, 11, "Bob").await;
    grant(&vk, &bob, "Ticket:5", &[("read", "1")]).await;
    let mut b = connect(addr, Some(ORIGIN), Some(&bob)).await.unwrap();
    recv(&mut b).await;
    send(
        &mut b,
        json!({"v":1,"id":1,"t":"watch","rooms":["Ticket:5","Ticket:6"]}),
    )
    .await;
    assert_eq!(recv(&mut b).await["rooms"], json!(["Ticket:5"]));
    let by = json!({"id":10,"name":"Alice"});

    publish(
        &vk,
        json!({"room":"Ticket:5","by":by,"events":[{"kind":"item.update","fields":["status"]}]}),
    )
    .await;
    assert_eq!(
        next_non_presence(&mut b).await,
        Some(json!({"v":1,"t":"changed","room":"Ticket:5"})),
        "the row changed: no fields, no author"
    );

    // A followup's visibility needs more than `read`: the list is not told.
    publish(&vk, json!({"room":"Ticket:5","by":by,"events":[{"kind":"followup.add",
        "item":{"type":"ITILFollowup","id":3},"vis":{"right":"followup","private":true,"uids":[10]}}]})).await;
    assert_eq!(next_non_presence(&mut b).await, None, "followup: nothing");

    // An approval's visibility needs more than `read`: the list is not told either.
    publish(
        &vk,
        json!({"room":"Ticket:5","by":by,"events":[{"kind":"validation.add",
        "item":{"type":"TicketValidation","id":6},"vis":{"right":"validation","uids":[10]}}]}),
    )
    .await;
    assert_eq!(next_non_presence(&mut b).await, None, "validation: nothing");

    // Rights on the item may be gone: nothing either.
    publish(
        &vk,
        json!({"room":"Ticket:5","by":by,"regrant":true,"events":[{"kind":"actor.delete"}]}),
    )
    .await;
    assert_eq!(next_non_presence(&mut b).await, None, "regrant: nothing");

    // An item the list may not read is not followed.
    publish(
        &vk,
        json!({"room":"Ticket:6","by":by,"events":[{"kind":"item.update"}]}),
    )
    .await;
    assert_eq!(
        next_non_presence(&mut b).await,
        None,
        "unreadable item: nothing"
    );

    send(&mut b, json!({"v":1,"id":2,"t":"watch","rooms":[]})).await;
    assert_eq!(recv(&mut b).await["rooms"], json!([]));
    publish(
        &vk,
        json!({"room":"Ticket:5","by":by,"events":[{"kind":"item.update"}]}),
    )
    .await;
    assert_eq!(next_non_presence(&mut b).await, None, "unwatched: nothing");
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn regrant_evicts_watched_room_when_grant_is_deleted() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;
    let bob = session(&vk, 21, "Bob").await;
    grant(&vk, &bob, "Ticket:5", &[("read", "1")]).await;
    let mut b = connect(addr, Some(ORIGIN), Some(&bob)).await.unwrap();
    recv(&mut b).await;
    send(
        &mut b,
        json!({"v":1,"id":1,"t":"watch","rooms":["Ticket:5"]}),
    )
    .await;
    assert_eq!(recv(&mut b).await["rooms"], json!(["Ticket:5"]));

    // GLPI revokes Bob's grant on Ticket:5 and publishes a regrant.
    let _: () = vk
        .client
        .del(format!(
            "rt:g:{}:Ticket:5",
            glpi_realtime::auth::token_hash(&bob)
        ))
        .await
        .unwrap();
    let by = json!({"id":10,"name":"Alice"});
    publish(
        &vk,
        json!({"room":"Ticket:5","by":by,"regrant":true,"events":[{"kind":"actor.delete"}]}),
    )
    .await;
    // Allow WatchRegrant to run, then publish a subsequent readable item.update.
    tokio::time::sleep(Duration::from_millis(150)).await;
    publish(
        &vk,
        json!({"room":"Ticket:5","by":by,"events":[{"kind":"item.update","fields":["status"]}]}),
    )
    .await;
    assert_eq!(
        next_non_presence(&mut b).await,
        None,
        "revoked watched room must not receive subsequent changed frames"
    );
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn watch_refreshes_session_anon_view_and_revocation() {
    let vk = valkey_or_skip!();
    let mut cfg = config(&vk);
    cfg.revocation.keyspace_events = false;
    cfg.revocation.sweep_interval_secs = 3600;
    let (srv, addr) = start(cfg).await;

    // Alice is a support agent with an anonymized display name for helpdesk viewers.
    let alice = session(&vk, 10, "Alice Real").await;
    let alice_hash = glpi_realtime::auth::token_hash(&alice);
    let _: () = vk
        .client
        .hset(
            format!("rt:s:{alice_hash}"),
            (
                "anon",
                r##"{"name":"Helpdesk Agent","avatar":{"picture":"","initials":"HA","color":"#888888","fg":"#ffffff"}}"##,
            ),
        )
        .await
        .unwrap();
    grant(&vk, &alice, "Ticket:5", &[("read", "1")]).await;
    let mut a = on_item(addr, &alice, "Ticket:5").await;
    recv_presence(&mut a, "Ticket:5").await;

    // Bob initially connects with anon_view = 0 (Entity A without anonymization).
    let bob = session(&vk, 22, "Bob").await;
    let bob_hash = glpi_realtime::auth::token_hash(&bob);
    grant(&vk, &bob, "Ticket:5", &[("read", "1")]).await;
    let mut b = connect(addr, Some(ORIGIN), Some(&bob)).await.unwrap();
    recv(&mut b).await;

    // GLPI updates Bob's session to Entity B with anonymize_support_agents enabled (anon_view = 1).
    let _: () = vk
        .client
        .hset(format!("rt:s:{bob_hash}"), ("anon_view", "1"))
        .await
        .unwrap();

    // Bob watches the ticket list: watch() must refresh session so Alice is anonymized.
    send(
        &mut b,
        json!({"v":1,"id":1,"t":"watch","rooms":["Ticket:5"]}),
    )
    .await;
    assert_eq!(recv(&mut b).await["t"], "watching");
    let p = recv_presence(&mut b, "Ticket:5").await;
    let alice_entry = p["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|u| u["id"] == 10)
        .expect("Alice in watched presence");
    assert_eq!(
        alice_entry["name"], "Helpdesk Agent",
        "watch() must refresh anon_view from Valkey before pushing presence"
    );

    // If Bob's session is revoked while keyspace_events=false, watch() closes with bye{revoked}.
    let _: () = vk.client.del(format!("rt:s:{bob_hash}")).await.unwrap();
    send(
        &mut b,
        json!({"v":1,"id":2,"t":"watch","rooms":["Ticket:5"]}),
    )
    .await;
    let bye = recv_matching(&mut b, Duration::from_secs(3), |m| m["t"] == "bye")
        .await
        .expect("revoked session must receive bye on watch");
    assert_eq!(bye["reason"], "revoked");
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn regrant_blocks_presence_even_when_connection_also_watches_same_room() {
    let vk = valkey_or_skip!();
    let (srv, addr) = start(config(&vk)).await;

    // Wait for events listener to be subscribed on rt:ev.
    for _ in 0..200 {
        let v: Vec<fred::types::Value> = vk
            .client
            .custom(fred::cmd!("PUBSUB"), vec!["NUMSUB", "rt:ev"])
            .await
            .unwrap();
        if v.get(1).and_then(|n| n.as_i64()).is_some_and(|n| n > 0) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Alice joins AND watches Ticket:77 on the same WebSocket (SharedWorker with form + list tab).
    let alice = session(&vk, 10, "Alice").await;
    grant(&vk, &alice, "Ticket:77", &[("read", "1")]).await;
    let mut a = on_item(addr, &alice, "Ticket:77").await;
    recv_presence(&mut a, "Ticket:77").await;
    send(
        &mut a,
        json!({"v":1,"id":1,"t":"watch","rooms":["Ticket:77"]}),
    )
    .await;
    assert_eq!(
        recv_matching(&mut a, Duration::from_secs(3), |m| m["t"] == "watching")
            .await
            .unwrap()["t"],
        "watching"
    );
    // Drain any initial watch presence frame.
    let _ = recv_matching(&mut a, Duration::from_millis(200), |m| m["t"] == "presence").await;

    // GLPI publishes a targeted regrant (or rights shrink while grant is being rotated):
    // even if the read grant is still temporarily readable, regrant must immediately stop
    // watch presence too so a stale member cannot receive updates via its watcher slot.
    let alice_hash = glpi_realtime::auth::token_hash(&alice);
    let _: i64 = vk
        .client
        .publish(
            "rt:ev",
            json!({"room":"Ticket:77","by":{"id":1,"name":"Admin"},"regrant":true,"sessions":[alice_hash]})
                .to_string(),
        )
        .await
        .unwrap();
    assert_eq!(
        recv_matching(&mut a, Duration::from_secs(3), |m| m["t"] == "regrant")
            .await
            .expect("Alice must receive regrant")["room"],
        "Ticket:77"
    );

    // Bob now joins Ticket:77: Alice (stale on Ticket:77) must NOT receive Bob's presence via watch.
    let bob = session(&vk, 20, "Bob").await;
    grant(&vk, &bob, "Ticket:77", &[("read", "1")]).await;
    let mut b = on_item(addr, &bob, "Ticket:77").await;
    recv_presence(&mut b, "Ticket:77").await;

    let leaked = recv_matching(&mut a, Duration::from_millis(400), |m| {
        m["t"] == "presence" && m["room"] == "Ticket:77"
    })
    .await;
    assert!(
        leaked.is_none(),
        "stale room member also watching Ticket:77 leaked presence after regrant: {leaked:?}"
    );

    srv.stop().await.unwrap();
}

#[tokio::test]
async fn watch_many_charges_proportional_rate_limit_tokens() {
    let vk = valkey_or_skip!();
    let mut cfg = config(&vk);
    cfg.limits.messages_per_second = 1;
    cfg.limits.burst = 10;
    cfg.limits.max_violations = 2;
    let (srv, addr) = start(cfg).await;
    let alice = session(&vk, 30, "Alice").await;

    let mut batch_a = Vec::new();
    let mut batch_b = Vec::new();
    for i in 1..=50 {
        let r = format!("Ticket:{i}");
        grant(&vk, &alice, &r, &[("read", "1")]).await;
        batch_a.push(r);
    }
    for i in 51..=100 {
        let r = format!("Ticket:{i}");
        grant(&vk, &alice, &r, &[("read", "1")]).await;
        batch_b.push(r);
    }

    let mut ws = connect(addr, Some(ORIGIN), Some(&alice)).await.unwrap();
    recv(&mut ws).await;

    // First 50-room watch costs 5 tokens (1 + 4 extra): succeeds cleanly on burst=10.
    send(&mut ws, json!({"v":1,"id":1,"t":"watch","rooms":batch_a})).await;
    let w1 = recv_matching(&mut ws, Duration::from_secs(3), |m| m["id"] == 1)
        .await
        .expect("first 50-room watch must succeed");
    assert_eq!(w1["t"], "watching");

    // Repeatedly resending the IDENTICAL 50-room watch also hits store.readable() on all 50 rooms
    // and must drain proportional tokens rather than bypassing rate limits for 1 token.
    for id in 2..=6 {
        send(&mut ws, json!({"v":1,"id":id,"t":"watch","rooms":batch_a})).await;
    }
    let rl_same = recv_matching(&mut ws, Duration::from_secs(3), |m| {
        m["t"] == "error" && m["code"] == "rate_limited"
    })
    .await;
    assert!(
        rl_same.is_some(),
        "repeated identical 50-room watch frames must trigger proportional rate_limited"
    );

    // Separate user swapping 50 new rooms also triggers proportional rate_limited.
    let bob = session(&vk, 31, "Bob").await;
    for r in batch_a.iter().chain(batch_b.iter()) {
        grant(&vk, &bob, r, &[("read", "1")]).await;
    }
    let mut ws2 = connect(addr, Some(ORIGIN), Some(&bob)).await.unwrap();
    recv(&mut ws2).await;
    for id in 1..=6 {
        let rooms = if id % 2 == 0 { &batch_b } else { &batch_a };
        send(&mut ws2, json!({"v":1,"id":id,"t":"watch","rooms":rooms})).await;
    }
    let rl_swap = recv_matching(&mut ws2, Duration::from_secs(3), |m| {
        m["t"] == "error" && m["code"] == "rate_limited"
    })
    .await;
    assert!(
        rl_swap.is_some(),
        "repeated 50-room watch swaps must trigger proportional rate_limited"
    );
    srv.stop().await.unwrap();
}
