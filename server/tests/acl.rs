//! The server as the ACL user of deploy/examples/valkey.conf.example (rt-server): every
//! command and pub/sub channel it uses must be allowed there, including Lua scripts
//! (locks, drafts), hash field TTLs (HEXPIRE), status heartbeats, and keyspace
//! notifications (instant logout), which Valkey checks literally and denies without an
//! error the user sees.

mod common;

use std::time::Duration;

use common::*;
use fred::interfaces::PubsubInterface;
use fred::prelude::*;
use serde_json::{Value, json};

const EXAMPLE: &str = include_str!("../../deploy/examples/valkey.conf.example");
const PASSWORD: &str = "CHANGE-ME-server";

const FULL_GRANT: &[(&str, &str)] = &[
    ("read", "1"),
    ("update", "1"),
    ("solve", "1"),
    ("add_followup", "1"),
    ("see_private_followup", "1"),
];

/// `--user <rules>` arguments for the example's users (rt-*); the default user is left on
/// for the test's own client.
fn example_users() -> Vec<String> {
    let mut args = Vec::new();
    for line in EXAMPLE.lines().filter(|l| l.starts_with("user rt-")) {
        args.push("--user".to_string());
        args.extend(line.split_whitespace().skip(1).map(String::from));
    }
    assert!(
        EXAMPLE.contains(&format!("user rt-server on >{PASSWORD} ")),
        "the example's rt-server user and placeholder password"
    );
    args
}

fn acl_config(vk: &Valkey) -> glpi_realtime::config::Config {
    let mut cfg = config(vk);
    cfg.valkey.username = Some("rt-server".into());
    cfg.valkey.password = Some(PASSWORD.into());
    cfg
}

/// Waits until Valkey reports at least one subscriber on `channel`.
async fn wait_for_subscriber(vk: &Valkey, channel: &str) {
    for _ in 0..100 {
        let n: Vec<fred::types::Value> = vk.client.pubsub_numsub(channel).await.unwrap();
        if n.get(1)
            .and_then(fred::types::Value::as_i64)
            .is_some_and(|c| c > 0)
        {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("no subscriber on `{channel}`: denied by rt-server ACL?");
}

#[tokio::test]
async fn the_example_acl_user_is_enough_for_the_server() {
    let users = example_users();
    let users: Vec<&str> = users.iter().map(String::as_str).collect();
    let Some(vk) = valkey_with(&users, None).await else {
        return eprintln!("valkey-server not found: test skipped");
    };
    let mut cfg = acl_config(&vk);
    cfg.revocation.sweep_interval_secs = 3600;
    cfg.revocation.keyspace_events = true;
    let (srv, addr) = start(cfg).await;

    // 1. Health check (PING) and all four pub/sub channels (events, presence, locks, drafts).
    let (status_code, _) = http_get(addr, "/health").await;
    assert_eq!(status_code, 200, "/health must succeed under rt-server ACL");
    for ch in ["rt:ev", "rt:pc", "rt:lc", "rt:dc"] {
        wait_for_subscriber(&vk, ch).await;
    }

    // 2. Status heartbeat (SET rt:srv:* EX).
    let srv_key = {
        let mut found = None;
        for _ in 0..100 {
            let keys: Vec<String> = vk
                .client
                .custom(fred::cmd!("KEYS"), vec!["rt:srv:*"])
                .await
                .unwrap();
            if let Some(k) = keys.into_iter().next() {
                found = Some(k);
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        found.expect("status heartbeat key rt:srv:* not written under rt-server ACL")
    };
    let raw_status: String = vk.client.get(&srv_key).await.unwrap();
    let status_json: Value = serde_json::from_str(&raw_status).unwrap();
    assert_eq!(
        status_json["keyspace_config"], "unknown",
        "CONFIG GET is intentionally absent from rt-server ACL: {status_json}"
    );
    let srv_ttl: i64 = vk.client.ttl(&srv_key).await.unwrap();
    assert!(srv_ttl > 0, "status key without TTL: {srv_ttl}");

    // 3. Auth (HGETALL rt:s:*), watch (HGET rt:g:* read), and sub (HGETALL rt:g:*).
    let alice_tok = session(&vk, 5, "Alice").await;
    let bob_tok = session(&vk, 6, "Bob").await;
    let carol_tok = session(&vk, 7, "Carol").await;
    grant(&vk, &alice_tok, "Ticket:1", FULL_GRANT).await;
    grant(&vk, &alice_tok, "Ticket:2", &[("read", "1")]).await;
    grant(&vk, &bob_tok, "Ticket:1", FULL_GRANT).await;
    grant(&vk, &carol_tok, "Ticket:1", &[("read", "1")]).await;

    let mut alice = connect(addr, Some(ORIGIN), Some(&alice_tok)).await.unwrap();
    let alice_hello = recv(&mut alice).await;
    assert_eq!(alice_hello["t"], "hello");
    let mut bob = connect(addr, Some(ORIGIN), Some(&bob_tok)).await.unwrap();
    let bob_hello = recv(&mut bob).await;
    assert_eq!(bob_hello["t"], "hello");
    let bob_conn = bob_hello["conn"].as_str().unwrap().to_string();

    // Watch exercises pipelined HGET on grants.
    send(
        &mut alice,
        json!({"v":1,"id":1,"t":"watch","rooms":["Ticket:1","Ticket:2"]}),
    )
    .await;
    let watching = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == 1)
        .await
        .expect("watching reply");
    assert_eq!(watching["t"], "watching");
    assert_eq!(watching["rooms"], json!(["Ticket:1", "Ticket:2"]));

    // 4. Presence: HSET, HEXPIRE, HDEL, HGETALL, PUBLISH/SUBSCRIBE on rt:pc.
    send(&mut alice, json!({"v":1,"t":"sub","room":"Ticket:1"})).await;
    assert_eq!(recv(&mut alice).await["t"], "subscribed");
    assert_eq!(
        present(&recv_presence(&mut alice, "Ticket:1").await),
        vec![5]
    );

    send(&mut bob, json!({"v":1,"t":"sub","room":"Ticket:1"})).await;
    assert_eq!(recv(&mut bob).await["t"], "subscribed");
    assert_eq!(
        present(&recv_presence(&mut bob, "Ticket:1").await),
        vec![5, 6]
    );

    // Every presence field must have a TTL (HEXPIRE refusal in a pipeline would go unnoticed).
    let fields: Vec<String> = vk.client.hkeys("rt:p:Ticket:1").await.unwrap();
    assert_eq!(fields.len(), 2, "{fields:?}");
    for f in &fields {
        let ttls: Vec<i64> = vk
            .client
            .custom(
                fred::cmd!("HTTL"),
                vec!["rt:p:Ticket:1", "FIELDS", "1", f.as_str()],
            )
            .await
            .unwrap();
        assert!(ttls[0] > 0, "presence entry `{f}` without TTL: {ttls:?}");
    }

    // HDEL on unsub: Carol joins then leaves, field count returns to 2.
    let mut carol = connect(addr, Some(ORIGIN), Some(&carol_tok)).await.unwrap();
    assert_eq!(recv(&mut carol).await["t"], "hello");
    send(&mut carol, json!({"v":1,"t":"sub","room":"Ticket:1"})).await;
    assert_eq!(recv(&mut carol).await["t"], "subscribed");
    let count_with_carol: i64 = vk.client.hlen("rt:p:Ticket:1").await.unwrap();
    assert_eq!(count_with_carol, 3);
    send(&mut carol, json!({"v":1,"t":"unsub","room":"Ticket:1"})).await;
    assert_eq!(recv(&mut carol).await["t"], "unsubscribed");
    let count_after_unsub: i64 = vk.client.hlen("rt:p:Ticket:1").await.unwrap();
    assert_eq!(
        count_after_unsub, 2,
        "HDEL on unsub failed under rt-server ACL"
    );
    drop(carol);

    // Remote presence pub/sub on rt:pc.
    let _: () = vk
        .client
        .hset(
            "rt:p:Ticket:1",
            (
                "remote-conn",
                r#"{"uid":99,"name":"Remote","since":1,"active":true}"#,
            ),
        )
        .await
        .unwrap();
    let _: i64 = vk
        .client
        .publish("rt:pc", r#"{"room":"Ticket:1","from":"other-instance"}"#)
        .await
        .unwrap();
    let p_remote = recv_matching(&mut alice, Duration::from_secs(3), |m| {
        m["t"] == "presence" && m["room"] == "Ticket:1" && present(m).contains(&99)
    })
    .await
    .expect("remote presence update not received via rt:pc");
    assert!(present(&p_remote).contains(&99));
    let _: i64 = vk
        .client
        .hdel("rt:p:Ticket:1", "remote-conn")
        .await
        .unwrap();
    let _: i64 = vk
        .client
        .publish("rt:pc", r#"{"room":"Ticket:1","from":"other-instance"}"#)
        .await
        .unwrap();
    recv_matching(&mut alice, Duration::from_secs(3), |m| {
        m["t"] == "presence" && m["room"] == "Ticket:1" && !present(m).contains(&99)
    })
    .await
    .expect("remote presence cleanup");

    // 5. Locks: take, renew, reason update, force takeover, release, and remote rt:lc pub/sub.
    send(
        &mut alice,
        json!({"v":1,"id":9,"t":"lock","room":"Ticket:1","force":false}),
    )
    .await;
    let r = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == 9)
        .await
        .expect("lock take answered");
    assert_eq!(r["holder"]["id"], 5, "{r}");

    // Renew (same conn, same reason -> Lua PEXPIRE).
    send(
        &mut alice,
        json!({"v":1,"id":10,"t":"lock","room":"Ticket:1","force":false}),
    )
    .await;
    let r = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == 10)
        .await
        .expect("lock renew answered");
    assert_eq!(r["holder"]["id"], 5, "{r}");

    // Renew with reason update (same conn, new reason -> Lua SET PX).
    send(
        &mut alice,
        json!({"v":1,"id":11,"t":"lock","room":"Ticket:1","force":false,"reason":"pending"}),
    )
    .await;
    let r = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == 11)
        .await
        .expect("lock reason update answered");
    assert_eq!(r["holder"]["reason"], "pending", "{r}");

    // Force takeover when holder is inactive (can_take_over: GET + HGETALL, Lua SET PX).
    send(&mut alice, json!({"v":1,"t":"activity","active":false})).await;
    recv_matching(&mut bob, Duration::from_secs(3), |m| {
        m["t"] == "presence"
            && m["users"]
                .as_array()
                .is_some_and(|u| u.iter().any(|x| x["id"] == 5 && x["active"] == false))
    })
    .await
    .expect("bob sees alice inactive");
    send(
        &mut bob,
        json!({"v":1,"id":12,"t":"lock","room":"Ticket:1","force":true}),
    )
    .await;
    let r = recv_matching(&mut bob, Duration::from_secs(3), |m| m["id"] == 12)
        .await
        .expect("lock force answered");
    assert_eq!(r["holder"]["id"], 6, "{r}");

    // Release (Lua RELEASE: GET + DEL + PUBLISH rt:lc).
    send(
        &mut bob,
        json!({"v":1,"id":13,"t":"unlock","room":"Ticket:1"}),
    )
    .await;
    let r = recv_matching(&mut bob, Duration::from_secs(3), |m| m["id"] == 13)
        .await
        .expect("unlock answered");
    assert_eq!(r["holder"], Value::Null, "{r}");
    let lock_exists: i64 = vk.client.exists("rt:l:Ticket:1").await.unwrap();
    assert_eq!(lock_exists, 0, "lock key must be deleted on unlock");

    // Remote lock pub/sub on rt:lc.
    let _: () = vk
        .client
        .set(
            "rt:l:Ticket:1",
            r#"{"conn":"remote-lock","id":99,"name":"Remote","since":1}"#,
            Some(Expiration::EX(30)),
            None,
            false,
        )
        .await
        .unwrap();
    let _: i64 = vk
        .client
        .publish(
            "rt:lc",
            r#"{"room":"Ticket:1","scope":"fields","from":"other-instance"}"#,
        )
        .await
        .unwrap();
    let remote_lock = recv_matching(&mut alice, Duration::from_secs(3), |m| {
        m["t"] == "lock" && m["room"] == "Ticket:1" && m["holder"]["id"] == 99
    })
    .await
    .expect("remote lock update not received via rt:lc");
    assert_eq!(remote_lock["holder"]["id"], 99);
    let _: i64 = vk.client.del("rt:l:Ticket:1").await.unwrap();

    // Compose indicator in presence (HSET + HEXPIRE + PUBLISH rt:pc).
    send(
        &mut alice,
        json!({"v":1,"t":"compose","room":"Ticket:1","kind":"followup"}),
    )
    .await;
    recv_matching(&mut bob, Duration::from_secs(3), |m| {
        m["t"] == "presence"
            && m["users"].as_array().is_some_and(|u| {
                u.iter()
                    .any(|x| x["id"] == 5 && x["composing"] == "followup")
            })
    })
    .await
    .expect("bob sees alice composing");
    send(
        &mut alice,
        json!({"v":1,"t":"compose","room":"Ticket:1","kind":null}),
    )
    .await;

    // Solution scope lock + unlock under rt-server ACL.
    send(
        &mut alice,
        json!({"v":1,"id":14,"t":"lock","room":"Ticket:1","scope":"solution","force":false}),
    )
    .await;
    let r = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == 14)
        .await
        .expect("solution lock answered");
    assert_eq!(r["scope"], "solution");
    assert_eq!(r["holder"]["id"], 5);
    send(
        &mut alice,
        json!({"v":1,"id":15,"t":"unlock","room":"Ticket:1","scope":"solution"}),
    )
    .await;
    let r = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == 15)
        .await
        .expect("solution unlock answered");
    assert_eq!(r["holder"], Value::Null);

    // 6. Drafts: pre-draft image put, write (PEXPIRE promotion), image get, patch, watch,
    // request, targeted handoff, take, end (Lua WRITE/END/PUT_IMAGE), and remote rt:dc.
    send(&mut alice, json!({"v":1,"t":"activity","active":true})).await;
    recv_matching(&mut bob, Duration::from_secs(3), |m| {
        m["t"] == "presence"
            && m["users"]
                .as_array()
                .is_some_and(|u| u.iter().any(|x| x["id"] == 5 && x["active"] == true))
    })
    .await
    .expect("bob sees alice active");

    // Pre-draft image upload (Lua PUT_IMAGE: HGET/HGETALL/HSET/HEXPIRE on rt:dl + rt:dil, SET EX on rt:di).
    let img_id = "0123456789abcdef";
    let png_b64 = "iVBORw0KGgoA";
    send(
        &mut alice,
        json!({
            "v":1,"id":16,"t":"draft_image_put",
            "room":"Ticket:1","kind":"followup",
            "image_id":img_id,"mime":"image/png","data":png_b64
        }),
    )
    .await;
    let img_ok = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == 16)
        .await
        .expect("draft_image_put reply");
    assert_eq!(img_ok["t"], "draft_image_ok", "{img_ok}");

    // Write (Lua WRITE: GET + SET EX + HSET/HEXPIRE + PEXPIRE promotion of pre-draft images + PUBLISH rt:dc).
    send(
        &mut alice,
        json!({"v":1,"t":"draft","room":"Ticket:1","kind":"followup","html":"<p>acl draft</p>","private":false}),
    )
    .await;
    let info = recv_matching(&mut bob, Duration::from_secs(3), |m| {
        m["t"] == "draft_info" && m["writer"]["id"] == 5
    })
    .await
    .expect("bob sees draft_info");
    assert_eq!(info["kind"], "followup");
    let rev1 = info["rev"].as_u64().unwrap();

    // Incremental draft_patch (GET + Lua WRITE).
    send(
        &mut alice,
        json!({
            "v":1,"t":"draft_patch","room":"Ticket:1","kind":"followup",
            "base_rev":rev1,"prefix":3,"suffix":4,"insert":"acl patched","private":false
        }),
    )
    .await;
    recv_matching(&mut bob, Duration::from_secs(3), |m| {
        m["t"] == "draft_info" && m["writer"]["id"] == 5 && m["rev"].as_u64() == Some(rev1 + 1)
    })
    .await
    .expect("bob sees draft_patch rev increment");

    // Watch (GET rt:d:Ticket:1:followup:default).
    send(
        &mut bob,
        json!({"v":1,"t":"draft_watch","room":"Ticket:1","kind":"followup","on":true}),
    )
    .await;
    let watched = recv_matching(&mut bob, Duration::from_secs(3), |m| {
        m["t"] == "draft" && m["draft"]["html"] == "<p>acl patched</p>"
    })
    .await
    .expect("bob receives watched patched draft");
    assert_eq!(watched["draft"]["writer"]["id"], 5);

    // Follower reads attached draft image (GET rt:di:...).
    send(
        &mut bob,
        json!({"v":1,"id":17,"t":"draft_image_get","room":"Ticket:1","kind":"followup","image_id":img_id}),
    )
    .await;
    let img = recv_matching(&mut bob, Duration::from_secs(3), |m| m["id"] == 17)
        .await
        .expect("draft_image_get reply");
    assert_eq!(img["t"], "draft_image", "{img}");
    assert_eq!(img["mime"], "image/png");
    assert_eq!(img["data"], png_b64);

    // Request hand (PUBLISH rt:dc Request) and targeted handoff (Lua WRITE + PUBLISH rt:dc DeliverDraft).
    send(
        &mut bob,
        json!({"v":1,"t":"draft_request","room":"Ticket:1","kind":"followup"}),
    )
    .await;
    let req_msg = recv_matching(&mut alice, Duration::from_secs(3), |m| {
        m["t"] == "draft_request" && m["by"]["id"] == 6
    })
    .await
    .expect("alice receives draft_request");
    assert_eq!(req_msg["by"]["conn"], bob_conn);

    send(
        &mut alice,
        json!({"v":1,"t":"draft_handoff","room":"Ticket:1","kind":"followup","to_conn":bob_conn}),
    )
    .await;
    let handed = recv_matching(&mut bob, Duration::from_secs(3), |m| {
        m["t"] == "draft" && m["draft"]["writer"]["id"] == 6
    })
    .await
    .expect("bob receives handed-off draft");
    assert_eq!(handed["draft"]["html"], "<p>acl patched</p>");

    // Alice reclaims via draft_take after Bob becomes inactive (GET + HGETALL + Lua WRITE force).
    send(&mut bob, json!({"v":1,"t":"activity","active":false})).await;
    recv_matching(&mut alice, Duration::from_secs(3), |m| {
        m["t"] == "presence"
            && m["users"]
                .as_array()
                .is_some_and(|u| u.iter().any(|x| x["id"] == 6 && x["active"] == false))
    })
    .await
    .expect("alice sees bob inactive for draft_take");
    send(
        &mut alice,
        json!({"v":1,"t":"draft_take","room":"Ticket:1","kind":"followup"}),
    )
    .await;
    let taken = recv_matching(&mut alice, Duration::from_secs(3), |m| {
        m["t"] == "draft" && m["draft"]["writer"]["id"] == 5
    })
    .await
    .expect("alice took over draft");
    assert_eq!(taken["draft"]["html"], "<p>acl patched</p>");

    // End (Lua END: GET + DEL draft + HDEL rt:dl + HGETALL/DEL rt:dil + DEL rt:di + PUBLISH rt:dc).
    send(
        &mut alice,
        json!({"v":1,"t":"draft_end","room":"Ticket:1","kind":"followup"}),
    )
    .await;
    recv_matching(&mut bob, Duration::from_secs(3), |m| {
        m["t"] == "draft_info" && m["writer"].is_null()
    })
    .await
    .expect("bob sees draft ended");
    let draft_exists: i64 = vk
        .client
        .exists("rt:d:Ticket:1:followup:default")
        .await
        .unwrap();
    assert_eq!(draft_exists, 0, "draft key must be deleted on draft_end");
    let img_exists: i64 = vk
        .client
        .exists(format!("rt:di:Ticket:1:followup:default:{img_id}"))
        .await
        .unwrap();
    assert_eq!(
        img_exists, 0,
        "draft image key must be deleted on draft_end"
    );
    let dil_exists: i64 = vk
        .client
        .exists("rt:dil:Ticket:1:followup:default")
        .await
        .unwrap();
    assert_eq!(
        dil_exists, 0,
        "draft image index must be deleted on draft_end"
    );

    // Remote draft pub/sub on rt:dc.
    let _: () = vk
        .client
        .set(
            "rt:d:Ticket:1:followup:default",
            r#"{"writer":{"conn":"remote-draft","id":99,"name":"Remote","since":1},"html":"<p>r</p>","private":false,"updated":1,"rev":1,"handoff_open":false}"#,
            Some(Expiration::EX(30)),
            None,
            false,
        )
        .await
        .unwrap();
    let _: i64 = vk
        .client
        .publish(
            "rt:dc",
            r#"{"op":"changed","room":"Ticket:1","kind":"followup","draft_id":"default","from":"other-instance"}"#,
        )
        .await
        .unwrap();
    let remote_draft = recv_matching(&mut alice, Duration::from_secs(3), |m| {
        m["t"] == "draft_info" && m["writer"]["id"] == 99
    })
    .await
    .expect("remote draft update not received via rt:dc");
    assert_eq!(remote_draft["writer"]["id"], 99);
    let _: i64 = vk
        .client
        .del("rt:d:Ticket:1:followup:default")
        .await
        .unwrap();

    // 7. Events pub/sub (rt:ev) and regrant.
    let _: i64 = vk
        .client
        .publish(
            "rt:ev",
            r#"{"room":"Ticket:1","by":{"id":6,"name":"Bob"},"events":[{"kind":"item.update","fields":["status"]}]}"#,
        )
        .await
        .unwrap();
    let ev = recv_matching(&mut alice, Duration::from_secs(3), |m| {
        m["t"] == "event" && m["kind"] == "item.update"
    })
    .await
    .expect("event not received via rt:ev");
    assert_eq!(ev["fields"], json!(["status"]));

    // Regrant: revoke Alice's grant and publish regrant batch.
    let _: i64 = vk
        .client
        .del(format!(
            "rt:g:{}:Ticket:1",
            glpi_realtime::auth::token_hash(&alice_tok)
        ))
        .await
        .unwrap();
    let _: i64 = vk
        .client
        .publish(
            "rt:ev",
            r#"{"room":"Ticket:1","by":{"id":6,"name":"Bob"},"regrant":true,"events":[]}"#,
        )
        .await
        .unwrap();
    let regrant = recv_matching(&mut alice, Duration::from_secs(3), |m| m["t"] == "regrant")
        .await
        .expect("regrant not received via rt:ev");
    assert_eq!(regrant["room"], "Ticket:1");
    send(
        &mut alice,
        json!({"v":1,"id":20,"t":"sub","room":"Ticket:1"}),
    )
    .await;
    let denied = recv_matching(&mut alice, Duration::from_secs(3), |m| m["id"] == 20)
        .await
        .expect("re-sub after regrant");
    assert_eq!(denied["code"], "forbidden");

    // 8. Instant logout via keyspace subscription (the sweep is off).
    tokio::time::sleep(Duration::from_millis(200)).await;
    let _: i64 = vk
        .client
        .del(format!(
            "rt:s:{}",
            glpi_realtime::auth::token_hash(&alice_tok)
        ))
        .await
        .unwrap();
    let bye = recv_matching(&mut alice, Duration::from_secs(1), |m| m["t"] == "bye")
        .await
        .expect("no bye within 1 s: keyspace notifications denied by the ACL?");
    assert_eq!(bye["reason"], "revoked");

    // 9. Shutdown removes the status heartbeat key (DEL rt:srv:*).
    srv.stop().await.unwrap();
    let remaining: Vec<String> = vk
        .client
        .custom(fred::cmd!("KEYS"), vec!["rt:srv:*"])
        .await
        .unwrap();
    assert!(
        remaining.is_empty(),
        "status key not deleted on shutdown: {remaining:?}"
    );
}

#[tokio::test]
async fn revocation_sweep_works_under_the_example_acl() {
    let users = example_users();
    let users: Vec<&str> = users.iter().map(String::as_str).collect();
    let Some(vk) = valkey_with(&users, None).await else {
        return eprintln!("valkey-server not found: test skipped");
    };
    let mut cfg = acl_config(&vk);
    cfg.revocation.keyspace_events = false;
    cfg.revocation.sweep_interval_secs = 1;
    let (srv, addr) = start(cfg).await;

    let tok = session(&vk, 5, "Alice").await;
    let mut ws = connect(addr, Some(ORIGIN), Some(&tok)).await.unwrap();
    assert_eq!(recv(&mut ws).await["t"], "hello");

    let _: i64 = vk
        .client
        .del(format!("rt:s:{}", glpi_realtime::auth::token_hash(&tok)))
        .await
        .unwrap();
    let bye = recv_matching(&mut ws, Duration::from_secs(3), |m| m["t"] == "bye")
        .await
        .expect("sweep did not revoke session: EXISTS denied by rt-server ACL?");
    assert_eq!(bye["reason"], "revoked");
    srv.stop().await.unwrap();
}

#[tokio::test]
async fn rt_server_acl_forbids_forging_sessions_grants_and_inbox_cache() {
    let users = example_users();
    let users: Vec<&str> = users.iter().map(String::as_str).collect();
    let Some(vk) = valkey_with(&users, None).await else {
        return eprintln!("valkey-server not found: test skipped");
    };
    let mut cfg =
        fred::prelude::Config::from_url_unix(&format!("unix://{}", vk.socket.display())).unwrap();
    cfg.database = Some(6);
    cfg.username = Some("rt-server".into());
    cfg.password = Some(PASSWORD.into());
    let client = Builder::from_config(cfg).build().unwrap();
    client.init().await.unwrap();

    for (label, res) in [
        (
            "HSET rt:s:*",
            client.hset::<i64, _, _>("rt:s:forged", ("uid", "1")).await,
        ),
        ("DEL rt:s:*", client.del::<i64, _>("rt:s:forged").await),
        (
            "HSET rt:g:*",
            client
                .hset::<i64, _, _>("rt:g:forged:Ticket:1", ("read", "1"))
                .await,
        ),
        (
            "HSET rt:ic:*",
            client.hset::<i64, _, _>("rt:ic:1", ("ctx", "{}")).await,
        ),
        (
            "GET rt:ic:*",
            client.get::<Option<String>, _>("rt:ic:1").await.map(|_| 0),
        ),
    ] {
        let err = res
            .expect_err(&format!("rt-server must be denied {label}"))
            .to_string();
        assert!(
            err.contains("NOPERM"),
            "{label} returned unexpected error: {err}"
        );
    }
    client.quit().await.unwrap();
}

/// Static guard: every `redis.call('CMD', ...)` inside Rust Lua scripts (`server/src/**/*.rs`)
/// must be explicitly allowed in `user rt-server` of `deploy/examples/valkey.conf.example`.
#[test]
fn every_lua_redis_call_is_allowed_by_example_acl() {
    use std::collections::HashSet;
    use std::path::Path;

    let rt_server_line = EXAMPLE
        .lines()
        .find(|l| l.trim_start().starts_with("user rt-server "))
        .expect("user rt-server line in valkey.conf.example");
    let allowed: HashSet<String> = rt_server_line
        .split_whitespace()
        .filter_map(|t| t.strip_prefix('+'))
        .map(str::to_ascii_lowercase)
        .collect();
    assert!(
        allowed.len() >= 20,
        "parsed {} commands from rt-server ACL",
        allowed.len()
    );

    fn collect_rs(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                collect_rs(&path, out);
            } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
                out.push(path);
            }
        }
    }

    let mut files = Vec::new();
    collect_rs(
        Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/src")),
        &mut files,
    );
    let mut found = HashSet::new();
    let mut disallowed = Vec::new();

    for path in files {
        let src = std::fs::read_to_string(&path).unwrap();
        for needle in ["redis.call(", "redis.pcall("] {
            let mut rest = src.as_str();
            while let Some(idx) = rest.find(needle) {
                rest = &rest[idx + needle.len()..];
                let trimmed = rest.trim_start();
                let quote = match trimmed.as_bytes().first() {
                    Some(b'\'') => '\'',
                    Some(b'"') => '"',
                    _ => continue,
                };
                let after_open = &trimmed[1..];
                let Some(end) = after_open.find(quote) else {
                    continue;
                };
                let cmd = after_open[..end].to_ascii_lowercase();
                if !cmd.is_empty() && cmd.chars().all(|c| c.is_ascii_alphanumeric() || c == '|') {
                    found.insert(cmd.clone());
                    if !allowed.contains(&cmd) {
                        disallowed.push(format!("{}: {needle}'{cmd}')", path.display()));
                    }
                }
            }
        }
    }

    assert!(
        found.len() >= 8,
        "expected at least 8 distinct Lua redis.call commands, found {found:?}"
    );
    assert!(
        disallowed.is_empty(),
        "Lua scripts call commands missing from rt-server ACL: {disallowed:?}"
    );
}
