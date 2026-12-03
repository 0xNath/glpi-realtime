//! The server as the ACL user of deploy/examples/valkey.conf.example (rt-server): every
//! command it sends must be allowed there, the keyspace subscription (instant logout)
//! included, which Valkey checks literally and denies without an error the user sees.

mod common;

use std::time::Duration;

use common::*;
use fred::prelude::*;
use serde_json::json;

const EXAMPLE: &str = include_str!("../../deploy/examples/valkey.conf.example");
const PASSWORD: &str = "CHANGE-ME-server";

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

/// The one field of the room's presence hash (this test's only connection).
async fn presence_field(vk: &Valkey) -> String {
    let fields: Vec<String> = vk.client.hkeys("rt:p:Ticket:1").await.unwrap();
    assert_eq!(fields.len(), 1, "{fields:?}");
    fields[0].clone()
}

#[tokio::test]
async fn the_example_acl_user_is_enough_for_the_server() {
    let users = example_users();
    let users: Vec<&str> = users.iter().map(String::as_str).collect();
    let Some(vk) = valkey_with(&users, None).await else {
        return eprintln!("valkey-server not found: test skipped");
    };
    let mut cfg = config(&vk);
    cfg.valkey.username = Some("rt-server".into());
    cfg.valkey.password = Some(PASSWORD.into());
    cfg.revocation.sweep_interval_secs = 3600;
    cfg.revocation.keyspace_events = true;
    let (srv, addr) = start(cfg).await;

    let tok = session(&vk, 5, "Alice").await;
    grant(&vk, &tok, "Ticket:1", &[("read", "1"), ("update", "1")]).await;
    let mut ws = connect(addr, Some(ORIGIN), Some(&tok)).await.unwrap();
    assert_eq!(recv(&mut ws).await["t"], "hello");

    // Grants (HGETALL), presence (HSET, HEXPIRE, PUBLISH/SUBSCRIBE).
    send(&mut ws, json!({"v":1,"t":"sub","room":"Ticket:1"})).await;
    assert_eq!(recv(&mut ws).await["t"], "subscribed");
    assert_eq!(present(&recv_presence(&mut ws, "Ticket:1").await), vec![5]);
    // The entry expires (HEXPIRE, whose refusal in a pipeline would go unnoticed).
    let ttls: Vec<i64> = vk
        .client
        .custom(
            fred::cmd!("HTTL"),
            vec![
                "rt:p:Ticket:1",
                "FIELDS",
                "1",
                presence_field(&vk).await.as_str(),
            ],
        )
        .await
        .unwrap();
    assert!(ttls[0] > 0, "presence entry without TTL: {ttls:?}");

    // Locks (Lua: GET, SET, PEXPIRE).
    send(
        &mut ws,
        json!({"v":1,"id":9,"t":"lock","room":"Ticket:1","force":false}),
    )
    .await;
    let r = recv_matching(&mut ws, Duration::from_secs(3), |m| m["id"] == 9)
        .await
        .expect("lock answered");
    assert_eq!(r["holder"]["id"], 5, "{r}");

    // Instant logout: the keyspace subscription was allowed (the sweep is off).
    tokio::time::sleep(Duration::from_millis(300)).await;
    let _: i64 = vk
        .client
        .del(format!("rt:s:{}", glpi_realtime::auth::token_hash(&tok)))
        .await
        .unwrap();
    let bye = recv_within(&mut ws, Duration::from_secs(1))
        .await
        .expect("no bye within 1 s: keyspace notifications denied by the ACL?");
    assert_eq!(bye["reason"], "revoked");
    srv.stop().await.unwrap();
}
