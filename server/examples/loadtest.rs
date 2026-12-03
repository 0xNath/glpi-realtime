//! Load test (step 6): N WebSocket clients on R items, against a server it starts itself
//! (default) or an existing one (`--addr`).
//!
//!   cargo run --release --example loadtest -- --valkey unix:///tmp/vk.sock --connections 20000 --rooms 2000
//!
//! It writes N sessions and their grants in Valkey (db 6, prefix rt:, as the plugin does),
//! opens the connections with a bounded concurrency, subscribes each to one item, then:
//! - handshake + subscription latency (p50/p95/p99/max);
//! - one item event per room published at once: time until every member received it;
//! - presence fan-out: one more member per room, time until the others saw the list;
//! - server memory (RSS, when started here).
//!
//! `--server-pid PID` (with `--addr`): the server's own memory (RSS once every client is
//! connected, and its peak) and CPU time, read from /proc — docs/operations.md's figures.
//!
//! `--check` (CI): exit code 1 unless every connection, event and presence update went
//! through, with every p99 under `--max-p99-ms` and the RSS under `--max-rss-mib`.
//!
//! Chaos / restart resilience flags:
//! - `--restart-server`: stops and restarts the embedded server on the same address while
//!   clients are connected, then reconnects, re-subscribes, and verifies 100% receive a
//!   post-restart event (incompatible with `--addr`).
//! - `--flush-valkey`: runs `FLUSHDB` on db 6 to simulate a Valkey restart without
//!   persistence, verifies every client is revoked, re-seeds sessions and grants with
//!   bounded jitter (`--recovery-jitter-ms`), reconnects, re-subscribes, and verifies
//!   100% receive a post-recovery event.
//!
//! Keys it created are removed at the end.

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use fred::prelude::*;
use futures_util::{SinkExt, StreamExt};
use glpi_realtime::auth::token_hash;
use glpi_realtime::config::{Config, Listen};
use tokio::sync::Semaphore;
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

const ORIGIN: &str = "https://loadtest.invalid";

struct Args {
    valkey: String,
    addr: Option<String>,
    /// Process of the server behind `--addr`, to report its memory and CPU.
    server_pid: Option<u32>,
    connections: usize,
    rooms: usize,
    concurrency: usize,
    /// Fail (exit code 1) unless every connection, event and presence went through, within
    /// these limits: the CI's regression guard.
    check: bool,
    max_p99_ms: u64,
    max_rss_mib: u64,
    /// Stop and restart the embedded server mid-run, then verify full recovery.
    restart_server: bool,
    /// Run `FLUSHDB` mid-run to simulate a Valkey restart without persistence, then verify
    /// revocation and full recovery.
    flush_valkey: bool,
    /// Upper bound (ms) on per-client jitter before re-seeding/reconnecting after `--flush-valkey`.
    recovery_jitter_ms: u64,
}

fn args() -> Args {
    let mut a = Args {
        valkey: "unix:///run/valkey/valkey.sock".into(),
        addr: None,
        server_pid: None,
        connections: 2000,
        rooms: 200,
        concurrency: 500,
        check: false,
        max_p99_ms: 1_000,
        max_rss_mib: 1_024,
        restart_server: false,
        flush_valkey: false,
        recovery_jitter_ms: 200,
    };
    let mut it = std::env::args().skip(1);
    while let Some(k) = it.next() {
        match k.as_str() {
            "--check" => {
                a.check = true;
                continue;
            }
            "--restart-server" => {
                a.restart_server = true;
                continue;
            }
            "--flush-valkey" => {
                a.flush_valkey = true;
                continue;
            }
            _ => {}
        }
        let v = it.next().unwrap_or_default();
        match k.as_str() {
            "--valkey" => a.valkey = v,
            "--addr" => a.addr = Some(v),
            "--server-pid" => a.server_pid = Some(v.parse().expect("--server-pid PID")),
            "--connections" => a.connections = v.parse().expect("--connections N"),
            "--rooms" => a.rooms = v.parse().expect("--rooms N"),
            "--concurrency" => a.concurrency = v.parse().expect("--concurrency N"),
            "--max-p99-ms" => a.max_p99_ms = v.parse().expect("--max-p99-ms N"),
            "--max-rss-mib" => a.max_rss_mib = v.parse().expect("--max-rss-mib N"),
            "--recovery-jitter-ms" => {
                a.recovery_jitter_ms = v.parse().expect("--recovery-jitter-ms N")
            }
            _ => panic!("unknown argument {k}"),
        }
    }
    a
}

fn token(generation: u64, i: usize) -> String {
    format!(
        "{:064x}",
        0x5eed_0000_0000_u64 + (generation << 32) + i as u64
    )
}

fn jitter_for(i: usize, max_ms: u64) -> Duration {
    if max_ms == 0 {
        return Duration::ZERO;
    }
    let h = (i as u64)
        .wrapping_mul(6364136223846793005)
        .wrapping_add(1442695040888963407)
        >> 33;
    Duration::from_millis(h % (max_ms + 1))
}

fn make_server_config(a: &Args, addr: SocketAddr) -> Config {
    let mut cfg = Config {
        listen: Listen::Tcp { addr },
        ..Config::default()
    };
    cfg.valkey.url = a.valkey.clone();
    cfg.security.allowed_origins = vec![ORIGIN.into()];
    cfg.limits.max_connections = a.connections + a.rooms + 1000;
    cfg.limits.max_connections_per_user = 2;
    cfg.limits.outbound_queue = 1024;
    if a.flush_valkey {
        // FLUSHDB does not emit keyspace delete events: keep the sweep short when we manage
        // the server so `--flush-valkey` revokes clients promptly.
        cfg.revocation.sweep_interval_secs = 1;
    }
    cfg
}

fn pct(v: &mut [Duration], p: f64) -> Duration {
    v.sort();
    v[((v.len() as f64 - 1.0) * p).round() as usize]
}

/// Prints the percentiles; returns the p99 (None without sample).
fn report(label: &str, v: &mut [Duration]) -> Option<Duration> {
    if v.is_empty() {
        println!("{label}: no sample");
        return None;
    }
    println!(
        "{label}: n={} p50={:?} p95={:?} p99={:?} max={:?}",
        v.len(),
        pct(v, 0.5),
        pct(v, 0.95),
        pct(v, 0.99),
        pct(v, 1.0)
    );
    Some(pct(v, 0.99))
}

/// A `/proc/<pid>/status` field in MiB (`VmRSS`, `VmHWM`).
fn status_mib(pid: &str, field: &str) -> Option<u64> {
    let s = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    let kb: u64 = s
        .lines()
        .find(|l| l.starts_with(field) && l[field.len()..].starts_with(':'))?
        .split_whitespace()
        .nth(1)?
        .parse()
        .ok()?;
    Some(kb / 1024)
}

fn rss_mib() -> Option<u64> {
    status_mib("self", "VmRSS")
}

/// User + system CPU time of a process (clock ticks of 1/100 s on Linux).
fn cpu_time(pid: u32) -> Option<Duration> {
    let s = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // Fields after the command name, which is in parentheses and may contain spaces.
    let mut f = s.rsplit_once(')')?.1.split_whitespace();
    let utime: u64 = f.nth(11)?.parse().ok()?;
    let stime: u64 = f.next()?.parse().ok()?;
    Some(Duration::from_millis((utime + stime) * 10))
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn next_json(
    ws: &mut Ws,
    pred: impl Fn(&serde_json::Value) -> bool,
) -> Option<serde_json::Value> {
    loop {
        let m = tokio::time::timeout(Duration::from_secs(30), ws.next())
            .await
            .ok()??
            .ok()?;
        if let Message::Text(t) = m {
            let v: serde_json::Value = serde_json::from_str(&t).ok()?;
            if pred(&v) {
                return Some(v);
            }
        }
    }
}

#[derive(Default)]
struct CloseInfo {
    bye_shutdown: bool,
    bye_revoked: bool,
    close_code: Option<u16>,
}

fn spawn_readers(
    wss: Vec<Ws>,
) -> (
    Vec<JoinHandle<CloseInfo>>,
    UnboundedReceiver<(&'static str, Instant)>,
) {
    let mut readers = Vec::with_capacity(wss.len());
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<(&'static str, Instant)>();
    for mut ws in wss {
        let tx = tx.clone();
        readers.push(tokio::spawn(async move {
            let mut info = CloseInfo::default();
            while let Some(res) = ws.next().await {
                match res {
                    Ok(Message::Text(t)) => {
                        if t.contains("\"t\":\"event\"") {
                            let _ = tx.send(("event", Instant::now()));
                        } else if t.contains("\"t\":\"presence\"") {
                            let _ = tx.send(("presence", Instant::now()));
                        } else if t.contains("\"t\":\"bye\"") {
                            if t.contains("\"shutdown\"") {
                                info.bye_shutdown = true;
                            } else if t.contains("\"revoked\"") {
                                info.bye_revoked = true;
                            }
                        }
                    }
                    Ok(Message::Close(frame)) => {
                        if let Some(f) = frame {
                            info.close_code = Some(f.code.into());
                        }
                        break;
                    }
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
            info
        }));
    }
    (readers, rx)
}

async fn drain_rx(rx: &mut UnboundedReceiver<(&'static str, Instant)>) {
    while tokio::time::timeout(Duration::from_millis(500), rx.recv())
        .await
        .is_ok()
    {}
}

async fn await_closes(readers: Vec<JoinHandle<CloseInfo>>, timeout: Duration) -> Vec<CloseInfo> {
    let deadline = Instant::now() + timeout;
    let mut closed = Vec::with_capacity(readers.len());
    for mut r in readers {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            r.abort();
            continue;
        }
        match tokio::time::timeout(rem, &mut r).await {
            Ok(Ok(info)) => closed.push(info),
            Ok(Err(_)) => {}
            Err(_) => r.abort(),
        }
    }
    closed
}

async fn wait_for_ev_subscriber(vk: &Client) -> anyhow::Result<()> {
    for _ in 0..250 {
        let reply: Vec<Value> = vk
            .custom(fred::cmd!("PUBSUB"), vec!["NUMSUB", "rt:ev"])
            .await?;
        if reply.get(1).and_then(Value::as_i64).unwrap_or(0) > 0 {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    anyhow::bail!("server did not subscribe to rt:ev in time");
}

async fn connect_all(
    addr: &str,
    count: usize,
    rooms: usize,
    concurrency: usize,
    generation: u64,
    reseed_vk: Option<Client>,
    jitter_ms: u64,
) -> (Vec<(Ws, String)>, Vec<Duration>, usize) {
    let sem = Arc::new(Semaphore::new(concurrency));
    let failed = Arc::new(AtomicUsize::new(0));
    let mut tasks = Vec::with_capacity(count);
    for i in 0..count {
        let (sem, failed, addr, vk) = (
            Arc::clone(&sem),
            Arc::clone(&failed),
            addr.to_string(),
            reseed_vk.clone(),
        );
        tasks.push(tokio::spawn(async move {
            if vk.is_some() {
                let d = jitter_for(i, jitter_ms);
                if !d.is_zero() {
                    tokio::time::sleep(d).await;
                }
            }
            let Ok(_p) = sem.acquire().await else {
                failed.fetch_add(1, Ordering::Relaxed);
                return None;
            };
            let t = Instant::now();
            let tok = token(generation, i);
            let room = format!("Ticket:{}", i % rooms + 1);
            if let Some(vk) = vk {
                let h = token_hash(&tok);
                let pipe = vk.pipeline();
                let seed_ok = async {
                    let _: () = pipe
                        .hset(
                            format!("rt:s:{h}"),
                            [("uid", (i + 1).to_string()), ("name", format!("User {i}"))],
                        )
                        .await?;
                    let _: () = pipe.expire(format!("rt:s:{h}"), 3600, None).await?;
                    let _: () = pipe
                        .hset(format!("rt:g:{h}:{room}"), [("read", "1")])
                        .await?;
                    let _: () = pipe.expire(format!("rt:g:{h}:{room}"), 3600, None).await?;
                    let _: Vec<Value> = pipe.all().await?;
                    Ok::<(), fred::error::Error>(())
                }
                .await
                .is_ok();
                if !seed_ok {
                    failed.fetch_add(1, Ordering::Relaxed);
                    return None;
                }
            }
            let Ok(mut req) = format!("ws://{addr}/ws").into_client_request() else {
                failed.fetch_add(1, Ordering::Relaxed);
                return None;
            };
            req.headers_mut()
                .insert("Origin", HeaderValue::from_static(ORIGIN));
            let Ok(cookie) = HeaderValue::from_str(&format!("glpi_rt={tok}")) else {
                failed.fetch_add(1, Ordering::Relaxed);
                return None;
            };
            req.headers_mut().insert("Cookie", cookie);
            let Ok((mut ws, _)) = tokio_tungstenite::connect_async(req).await else {
                failed.fetch_add(1, Ordering::Relaxed);
                return None;
            };
            if next_json(&mut ws, |m| m["t"] == "hello").await.is_none() {
                failed.fetch_add(1, Ordering::Relaxed);
                return None;
            }
            if ws
                .send(Message::Text(
                    serde_json::json!({"v":1,"t":"sub","room":room})
                        .to_string()
                        .into(),
                ))
                .await
                .is_err()
            {
                failed.fetch_add(1, Ordering::Relaxed);
                return None;
            }
            if next_json(&mut ws, |m| m["t"] == "subscribed")
                .await
                .is_none()
            {
                failed.fetch_add(1, Ordering::Relaxed);
                return None;
            }
            Some((ws, room, t.elapsed()))
        }));
    }
    let mut conns = Vec::with_capacity(count);
    let mut lat = Vec::with_capacity(count);
    for t in tasks {
        if let Ok(Some((ws, room, d))) = t.await {
            lat.push(d);
            conns.push((ws, room));
        }
    }
    (conns, lat, failed.load(Ordering::Relaxed))
}

async fn publish_and_verify_events(
    vk: &Client,
    rooms: usize,
    expected: usize,
    rx: &mut UnboundedReceiver<(&'static str, Instant)>,
    label: &str,
    limit: Duration,
    problems: &mut Vec<String>,
) -> anyhow::Result<()> {
    let t = Instant::now();
    for r in 1..=rooms {
        let batch = serde_json::json!({"room": format!("Ticket:{r}"), "by": {"id": 0, "name": "load"}, "events": [{"kind":"item.update","fields":["status"]}]});
        let _: i64 = vk.publish("rt:ev", batch.to_string()).await?;
    }
    let mut lat = Vec::with_capacity(expected);
    while lat.len() < expected {
        match tokio::time::timeout(Duration::from_secs(10), rx.recv()).await {
            Ok(Some(("event", at))) => lat.push(at - t),
            Ok(Some(_)) => {}
            _ => break,
        }
    }
    println!("{label}: {} of {expected} delivered", lat.len());
    if lat.len() < expected {
        problems.push(format!(
            "{label}: {} of {expected} events delivered",
            lat.len()
        ));
    }
    if let Some(p) = report(&format!("{label} (from publish)"), &mut lat).filter(|&p| p > limit) {
        problems.push(format!("{label} p99 {p:?} > {limit:?}"));
    }
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let a = args();
    if a.restart_server && a.addr.is_some() {
        anyhow::bail!(
            "--restart-server cannot be used with --addr (loadtest must manage the server)"
        );
    }
    let mut vcfg = if a.valkey.starts_with("unix://") {
        fred::prelude::Config::from_url_unix(&a.valkey)?
    } else {
        fred::prelude::Config::from_url(&a.valkey)?
    };
    vcfg.database = Some(6);
    let vk = Builder::from_config(vcfg).build()?;
    vk.init().await?;

    // Server: ours, or the given one.
    let (addr, mut server) = match &a.addr {
        Some(addr) => (addr.clone(), None),
        None => {
            let cfg = make_server_config(&a, "127.0.0.1:0".parse()?);
            let srv = glpi_realtime::server::start(cfg, None).await?;
            (srv.local_addr.unwrap().to_string(), Some(srv))
        }
    };
    println!(
        "server {addr}: {} connections on {} items",
        a.connections, a.rooms
    );

    // Sessions and grants, as the plugin writes them.
    let mut token_gen: u64 = 0;
    let mut seeded_count = a.connections + a.rooms;
    let t0 = Instant::now();
    for chunk in (0..seeded_count).collect::<Vec<_>>().chunks(1000) {
        let pipe = vk.pipeline();
        for &i in chunk {
            let h = token_hash(&token(token_gen, i));
            let _: () = pipe
                .hset(
                    format!("rt:s:{h}"),
                    [("uid", (i + 1).to_string()), ("name", format!("User {i}"))],
                )
                .await?;
            let _: () = pipe.expire(format!("rt:s:{h}"), 3600, None).await?;
            let room = format!("Ticket:{}", i % a.rooms + 1);
            let _: () = pipe
                .hset(format!("rt:g:{h}:{room}"), [("read", "1")])
                .await?;
            let _: () = pipe.expire(format!("rt:g:{h}:{room}"), 3600, None).await?;
        }
        let _: Vec<Value> = pipe.all().await?;
    }
    println!("setup: {:?}", t0.elapsed());

    // Connections.
    let cpu_start = a.server_pid.and_then(cpu_time);
    let started = Instant::now();
    let (conns, mut handshake, failures) = connect_all(
        &addr,
        a.connections,
        a.rooms,
        a.concurrency,
        token_gen,
        None,
        0,
    )
    .await;
    println!(
        "connected: {} in {:?} ({failures} failed){}",
        conns.len(),
        started.elapsed(),
        rss_mib()
            .map(|m| format!(", load test + server RSS {m} MiB"))
            .unwrap_or_default()
    );
    if let Some(pid) = a.server_pid
        && let Some(m) = status_mib(&pid.to_string(), "VmRSS")
    {
        println!(
            "server RSS {m} MiB ({} KiB per connection)",
            m * 1024 / conns.len().max(1) as u64
        );
    }
    let mut problems: Vec<String> = vec![];
    let limit = Duration::from_millis(a.max_p99_ms);
    if failures > 0 || conns.len() < a.connections {
        problems.push(format!("{} of {} connections", conns.len(), a.connections));
    }
    if let Some(m) = rss_mib().filter(|&m| m > a.max_rss_mib) {
        problems.push(format!("RSS {m} MiB > {} MiB", a.max_rss_mib));
    }
    if let Some(p) = report("handshake+sub", &mut handshake).filter(|&p| p > limit) {
        problems.push(format!("handshake p99 {p:?} > {limit:?}"));
    }

    // Drain the presence lists that followed the subscriptions.
    tokio::time::sleep(Duration::from_secs(2)).await;
    let (wss, rooms): (Vec<Ws>, Vec<String>) = conns.into_iter().unzip();
    let (mut readers, mut rx) = spawn_readers(wss);
    drain_rx(&mut rx).await;

    // One event per room, published at once.
    let expected = rooms.len();
    publish_and_verify_events(
        &vk,
        a.rooms,
        expected,
        &mut rx,
        "event delivery",
        limit,
        &mut problems,
    )
    .await?;

    // Presence fan-out: one newcomer per room.
    let t = Instant::now();
    let mut newcomers = vec![];
    for r in 0..a.rooms {
        let i = a.connections + r;
        let addr = addr.clone();
        newcomers.push(tokio::spawn(async move {
            let mut req = format!("ws://{addr}/ws").into_client_request().ok()?;
            req.headers_mut()
                .insert("Origin", HeaderValue::from_static(ORIGIN));
            req.headers_mut().insert(
                "Cookie",
                HeaderValue::from_str(&format!("glpi_rt={}", token(token_gen, i))).ok()?,
            );
            let (mut ws, _) = tokio_tungstenite::connect_async(req).await.ok()?;
            next_json(&mut ws, |m| m["t"] == "hello").await?;
            let room = format!("Ticket:{}", i % a.rooms + 1);
            ws.send(Message::Text(
                serde_json::json!({"v":1,"t":"sub","room":room})
                    .to_string()
                    .into(),
            ))
            .await
            .ok()?;
            next_json(&mut ws, |m| m["t"] == "subscribed").await?;
            Some(ws)
        }));
    }
    let mut keep = vec![];
    for n in newcomers {
        if let Ok(Some(ws)) = n.await {
            keep.push(ws);
        }
    }
    println!("newcomers connected: {} of {}", keep.len(), a.rooms);
    let mut pres = vec![];
    while pres.len() < expected {
        match tokio::time::timeout(Duration::from_secs(10), rx.recv()).await {
            Ok(Some(("presence", at))) => pres.push(at - t),
            Ok(Some(_)) => {}
            _ => break,
        }
    }
    println!("presence: {} of {expected} members told", pres.len());
    if pres.len() < expected {
        problems.push(format!("{} of {expected} presence updates", pres.len()));
    }
    if let Some(p) =
        report("presence fan-out (from first newcomer)", &mut pres).filter(|&p| p > limit)
    {
        problems.push(format!("presence p99 {p:?} > {limit:?}"));
    }
    drop(keep);

    // Chaos 1: server restart on the same address.
    if a.restart_server {
        let srv = server
            .take()
            .expect("server must be managed when --restart-server is set");
        let chaos_t0 = Instant::now();
        srv.stop().await?;
        let closed = await_closes(readers, Duration::from_secs(10)).await;
        let shutdown_ok = closed
            .iter()
            .filter(|c| c.bye_shutdown || c.close_code == Some(4000))
            .count();
        println!(
            "restart-server: stopped, {} of {expected} clients closed ({shutdown_ok} with bye/4000) in {:?}",
            closed.len(),
            chaos_t0.elapsed()
        );
        if closed.len() < expected {
            problems.push(format!(
                "restart-server: {} of {expected} clients closed on shutdown",
                closed.len()
            ));
        }

        let listen_addr: SocketAddr = addr.parse()?;
        let cfg = make_server_config(&a, listen_addr);
        server = Some(glpi_realtime::server::start(cfg, None).await?);

        let reconn_t0 = Instant::now();
        let (reconn, mut reconn_lat, reconn_failed) = connect_all(
            &addr,
            a.connections,
            a.rooms,
            a.concurrency,
            token_gen,
            None,
            0,
        )
        .await;
        println!(
            "restart-server recovered: {} of {} in {:?} (reconnect {:?}, {reconn_failed} failed)",
            reconn.len(),
            a.connections,
            chaos_t0.elapsed(),
            reconn_t0.elapsed()
        );
        if reconn_failed > 0 || reconn.len() < a.connections {
            problems.push(format!(
                "restart-server: {} of {} recovered ({reconn_failed} failed)",
                reconn.len(),
                a.connections
            ));
        }
        if let Some(p) =
            report("restart-server reconnect+sub", &mut reconn_lat).filter(|&p| p > limit)
        {
            problems.push(format!("restart-server reconnect p99 {p:?} > {limit:?}"));
        }

        let (wss, _): (Vec<Ws>, Vec<String>) = reconn.into_iter().unzip();
        let (new_readers, new_rx) = spawn_readers(wss);
        readers = new_readers;
        rx = new_rx;
        tokio::time::sleep(Duration::from_secs(1)).await;
        drain_rx(&mut rx).await;
        wait_for_ev_subscriber(&vk).await?;
        publish_and_verify_events(
            &vk,
            a.rooms,
            a.connections,
            &mut rx,
            "restart-server post-event",
            limit,
            &mut problems,
        )
        .await?;
    }

    // Chaos 2: Valkey FLUSHDB (simulates restart without persistence).
    if a.flush_valkey {
        let chaos_t0 = Instant::now();
        let _: Value = vk
            .custom(fred::cmd!("FLUSHDB"), Vec::<String>::new())
            .await?;
        let closed = await_closes(readers, Duration::from_secs(25)).await;
        let revoked = closed
            .iter()
            .filter(|c| c.bye_revoked || c.close_code == Some(4001))
            .count();
        println!(
            "flush-valkey: {} of {} clients revoked ({} closed total) in {:?}",
            revoked,
            a.connections,
            closed.len(),
            chaos_t0.elapsed()
        );
        if revoked < a.connections {
            problems.push(format!(
                "flush-valkey: {revoked} of {} clients revoked",
                a.connections
            ));
        }

        token_gen += 1;
        seeded_count = a.connections;
        let reconn_t0 = Instant::now();
        let (reconn, mut reconn_lat, reconn_failed) = connect_all(
            &addr,
            a.connections,
            a.rooms,
            a.concurrency,
            token_gen,
            Some(vk.clone()),
            a.recovery_jitter_ms,
        )
        .await;
        println!(
            "flush-valkey recovered: {} of {} in {:?} (re-seed+reconnect {:?}, jitter 0..={}ms, {reconn_failed} failed)",
            reconn.len(),
            a.connections,
            chaos_t0.elapsed(),
            reconn_t0.elapsed(),
            a.recovery_jitter_ms
        );
        if reconn_failed > 0 || reconn.len() < a.connections {
            problems.push(format!(
                "flush-valkey: {} of {} recovered ({reconn_failed} failed)",
                reconn.len(),
                a.connections
            ));
        }
        if let Some(p) =
            report("flush-valkey re-seed+reconnect+sub", &mut reconn_lat).filter(|&p| p > limit)
        {
            problems.push(format!("flush-valkey reconnect p99 {p:?} > {limit:?}"));
        }

        let (wss, _): (Vec<Ws>, Vec<String>) = reconn.into_iter().unzip();
        let (new_readers, new_rx) = spawn_readers(wss);
        readers = new_readers;
        rx = new_rx;
        tokio::time::sleep(Duration::from_secs(1)).await;
        drain_rx(&mut rx).await;
        wait_for_ev_subscriber(&vk).await?;
        publish_and_verify_events(
            &vk,
            a.rooms,
            a.connections,
            &mut rx,
            "flush-valkey post-event",
            limit,
            &mut problems,
        )
        .await?;
    }

    if let Some(pid) = a.server_pid {
        let p = pid.to_string();
        println!(
            "server: RSS {} MiB, peak {} MiB, CPU {:?} during the run",
            status_mib(&p, "VmRSS").unwrap_or(0),
            status_mib(&p, "VmHWM").unwrap_or(0),
            cpu_time(pid)
                .zip(cpu_start)
                .map(|(end, start)| end.saturating_sub(start))
                .unwrap_or_default()
        );
    }

    // Clean up.
    for r in readers {
        r.abort();
    }
    for chunk in (0..seeded_count).collect::<Vec<_>>().chunks(1000) {
        let pipe = vk.pipeline();
        for &i in chunk {
            let h = token_hash(&token(token_gen, i));
            let room = format!("Ticket:{}", i % a.rooms + 1);
            let _: () = pipe
                .del(vec![format!("rt:s:{h}"), format!("rt:g:{h}:{room}")])
                .await?;
        }
        let _: Vec<Value> = pipe.all().await?;
    }
    if let Some(s) = server {
        s.stop().await?;
    }
    if a.check {
        if !problems.is_empty() {
            anyhow::bail!("load check failed: {}", problems.join("; "));
        }
        println!(
            "load check passed (p99 <= {limit:?}, RSS <= {} MiB)",
            a.max_rss_mib
        );
    }
    Ok(())
}
