//! Read-only view of what the GLPI plugin writes into Valkey.
//!
//! Keys (prefix configurable, default `rt:`):
//! - `rt:s:{token_hash}` hash `uid`, `name`, `avatar`, `groups` — session, TTL slid by
//!   every GLPI request.
//! - `rt:g:{token_hash}:{Itemtype}:{id}` hash of `0`/`1` flags — rights computed by GLPI.
//! - `rt:ev` channel — item events and notifications (see `events`).

use std::collections::HashMap;

use fred::prelude::*;

use crate::avatar::{Anon, Avatar};
use crate::config::ValkeyConfig;
use crate::protocol::Room;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Session {
    pub uid: u64,
    pub name: String,
    pub avatar: Option<Avatar>,
    /// GLPI groups of the user (private tasks of "my groups").
    pub groups: Vec<u64>,
    /// How this user appears to self-service users when agents are anonymized.
    pub anon: Option<Anon>,
    /// This session must see support agents anonymized.
    pub anon_view: bool,
}

/// Rights of one session on one item, as computed by GLPI when the item was displayed.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Grant {
    flags: HashMap<String, bool>,
}

impl Grant {
    pub fn has(&self, flag: &str) -> bool {
        self.flags.get(flag).copied().unwrap_or(false)
    }

    pub fn from_flags(flags: impl IntoIterator<Item = (String, bool)>) -> Self {
        Self {
            flags: flags.into_iter().collect(),
        }
    }
}

#[derive(Clone)]
pub struct Store {
    pool: Pool,
    prefix: String,
}

pub fn fred_config(cfg: &ValkeyConfig) -> Result<Config, Error> {
    let mut c = if cfg.url.starts_with("unix://") {
        Config::from_url_unix(&cfg.url)?
    } else {
        Config::from_url(&cfg.url)?
    };
    c.database = Some(cfg.db);
    if let Some(p) = &cfg.password {
        c.password = Some(p.clone());
        c.username.clone_from(&cfg.username);
    }
    Ok(c)
}

/// How long a command may wait for Valkey (a reconnection included) before failing.
/// Every command is a single key operation: Valkey answers them in microseconds.
pub const COMMAND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// Reconnection after a loss of Valkey: at once, then backing off up to 5 s, forever.
fn reconnect_policy() -> ReconnectPolicy {
    ReconnectPolicy::new_exponential(0, 100, 5_000, 2)
}

/// True when Valkey rejected a command because of an ACL rule (`NOPERM`).
pub fn is_noperm(err: &Error) -> bool {
    err.details().to_ascii_uppercase().contains("NOPERM")
}

/// Outcome of opening a pub/sub [`Listener`].
pub enum ListenerOpen {
    Connected(Listener),
    /// Server shutdown was requested while connecting.
    Stopped,
    /// Valkey permanently rejected the subscription with an ACL `NOPERM` error.
    NoPerm,
}

/// Verifies that `sub` actually entered RESP2 Pub/Sub mode after `SUBSCRIBE`/`PSUBSCRIBE`.
///
/// In `fred 10.1.0`, `SUBSCRIBE`/`PSUBSCRIBE` have `has_no_responses() == true` and resolve
/// immediately on write without awaiting Valkey's reply, so an ACL `-NOPERM` error is silently
/// dropped unless we follow up with a request/response `PING`:
/// - In Pub/Sub mode (subscription accepted), Valkey replies `Array(["pong", ""])`.
/// - Outside Pub/Sub mode (subscription rejected by ACL), Valkey replies `String("PONG")`
///   or `Err(NOPERM)`.
pub async fn verify_subscribed(sub: &fred::clients::SubscriberClient) -> Result<(), Error> {
    match sub.ping::<Value>(None).await {
        Ok(Value::Array(_)) => Ok(()),
        Ok(_) => Err(Error::new(
            ErrorKind::Auth,
            "NOPERM: subscription rejected by Valkey ACL (connection did not enter pub/sub mode)",
        )),
        Err(e) => Err(e),
    }
}

/// A pub/sub client that does not give up. Its first connection is retried until Valkey
/// answers (the server may start before it). Callers handle resubscription explicitly via
/// `reconnect_rx()` so no detached `manage_subscriptions()` task can leak if `quit()` times out.
/// Returns `None` when the server stops meanwhile.
pub async fn subscriber(
    cfg: &ValkeyConfig,
    what: &'static str,
    stop: &mut tokio::sync::watch::Receiver<bool>,
) -> Option<fred::clients::SubscriberClient> {
    let mut delay = std::time::Duration::from_millis(250);
    loop {
        if *stop.borrow() {
            return None;
        }
        let attempt = fred_config(cfg).and_then(|c| {
            Builder::from_config(c)
                .with_connection_config(|c| {
                    c.connection_timeout = std::time::Duration::from_secs(2);
                })
                // Messages waiting for the listener; beyond, the oldest are lost (lag).
                // Bound subscribe/psubscribe/ping commands too so a stalled Valkey cannot hang a listener.
                .with_performance_config(|p| {
                    p.broadcast_channel_capacity = cfg.pubsub_buffer.max(1);
                    p.default_command_timeout = COMMAND_TIMEOUT;
                })
                .set_policy(reconnect_policy())
                .build_subscriber_client()
        });
        let error = match attempt {
            Ok(sub) => match sub.init().await {
                Ok(_) => {
                    tracing::info!(what, "subscriber connected");
                    return Some(sub);
                }
                Err(e) => {
                    let _ = sub.quit().await;
                    e
                }
            },
            Err(e) => e,
        };
        tracing::warn!(what, error = %error, retry_in_ms = delay.as_millis() as u64, "waiting for Valkey");
        tokio::select! {
            _ = stop.changed() => return None,
            _ = tokio::time::sleep(delay) => {}
        }
        delay = (delay * 2).min(std::time::Duration::from_secs(5));
    }
}

/// What a [`Listener`] hands to its loop.
pub enum Received {
    /// A text message published on the channel.
    Message(String),
    /// Messages may have been lost (the listener lagged behind a burst, or its subscriber
    /// reconnected): re-read the state from Valkey, tell clients to resync.
    Gap,
    /// The subscriber is gone for good.
    Closed,
}

/// Outcome of [`Listener::run`] when the pub/sub loop terminates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListenerExit {
    Stopped,
    NoPerm,
}

/// Event yielded by [`Listener::run`] to its consumer callback.
pub enum ListenerEvent {
    /// Subscribed to the channel (`reopened == true` after a reconnect).
    Connected { reopened: bool },
    /// Pub/sub gap (buffer lag or reconnect): state may have been missed.
    Gap,
    /// One text message published on the channel.
    Message(String),
}

/// One pub/sub channel, followed across Valkey reconnections. Valkey keeps nothing for
/// an absent or slow subscriber: every possible loss is reported as [`Received::Gap`],
/// counted and logged, never silent.
pub struct Listener {
    sub: fred::clients::SubscriberClient,
    rx: tokio::sync::broadcast::Receiver<fred::types::Message>,
    reconnect: tokio::sync::broadcast::Receiver<fred::types::config::Server>,
    channel: String,
    what: &'static str,
}

impl Listener {
    /// Subscribes to `channel` once Valkey answers (see [`subscriber`]). Retries transient
    /// errors with exponential backoff; stops permanently only on server shutdown or `NOPERM`.
    pub async fn open(
        cfg: &ValkeyConfig,
        what: &'static str,
        channel: String,
        stop: &mut tokio::sync::watch::Receiver<bool>,
    ) -> ListenerOpen {
        let mut delay = std::time::Duration::from_millis(250);
        loop {
            if *stop.borrow() {
                return ListenerOpen::Stopped;
            }
            let Some(sub) = subscriber(cfg, what, stop).await else {
                return ListenerOpen::Stopped;
            };
            let rx = sub.message_rx();
            let reconnect = sub.reconnect_rx();
            let subscribed = match sub.subscribe(channel.clone()).await {
                Ok(()) => verify_subscribed(&sub).await,
                Err(e) => Err(e),
            };
            match subscribed {
                Ok(()) => {
                    return ListenerOpen::Connected(Self {
                        sub,
                        rx,
                        reconnect,
                        channel,
                        what,
                    });
                }
                Err(e) if is_noperm(&e) => {
                    tracing::error!(what, error = %e, "subscriber permanently disabled by Valkey ACL");
                    let _ = sub.quit().await;
                    return ListenerOpen::NoPerm;
                }
                Err(e) => {
                    tracing::warn!(
                        what,
                        error = %e,
                        retry_in_ms = delay.as_millis() as u64,
                        "subscriber failed to subscribe, retrying"
                    );
                    let _ = sub.quit().await;
                }
            }
            tokio::select! {
                _ = stop.changed() => return ListenerOpen::Stopped,
                _ = tokio::time::sleep(delay) => {}
            }
            delay = (delay * 2).min(std::time::Duration::from_secs(5));
        }
    }

    pub async fn recv(&mut self) -> Received {
        use tokio::sync::broadcast::error::RecvError;
        loop {
            tokio::select! {
                m = self.rx.recv() => match m {
                    Ok(m) => match m.value.convert::<String>() {
                        Ok(text) => return Received::Message(text),
                        Err(_) => continue,
                    },
                    Err(RecvError::Lagged(n)) => {
                        metrics::counter!("rt_pubsub_lagged_total", "listener" => self.what)
                            .increment(n);
                        tracing::warn!(
                            what = self.what,
                            lost = n,
                            "pub/sub listener lagged behind, messages lost: clients resync \
                             (raise valkey.pubsub_buffer if this recurs)"
                        );
                        return Received::Gap;
                    }
                    Err(RecvError::Closed) => return self.closed(),
                },
                r = self.reconnect.recv() => match r {
                    Ok(_) | Err(RecvError::Lagged(_)) => {
                        // Re-subscribe and verify Valkey accepted Pub/Sub mode before resyncing.
                        let resub = match self.sub.subscribe(self.channel.clone()).await {
                            Ok(()) => verify_subscribed(&self.sub).await,
                            Err(e) => Err(e),
                        };
                        if let Err(e) = resub {
                            tracing::warn!(what = self.what, error = %e, "cannot subscribe again, reopening listener");
                            return Received::Closed;
                        }
                        metrics::counter!("rt_pubsub_reconnects_total", "listener" => self.what)
                            .increment(1);
                        tracing::info!(what = self.what, "subscriber reconnected: resync");
                        return Received::Gap;
                    }
                    Err(RecvError::Closed) => return self.closed(),
                },
            }
        }
    }

    fn closed(&self) -> Received {
        tracing::error!(what = self.what, "pub/sub listener closed");
        Received::Closed
    }

    pub async fn quit(self) {
        let _ = self.sub.quit().await;
    }

    /// Follows `channel` across disconnects with bounded exponential backoff (250 ms → 5 s,
    /// reset after 5 s of healthy uptime), invoking `on_event` for each connect, gap, and
    /// message. Stops cleanly on `stop`, `NOPERM`, or when `on_event` returns `false`.
    pub async fn run<F, Fut>(
        cfg: &ValkeyConfig,
        what: &'static str,
        channel: String,
        stop: &mut tokio::sync::watch::Receiver<bool>,
        mut on_event: F,
    ) -> ListenerExit
    where
        F: FnMut(ListenerEvent) -> Fut,
        Fut: std::future::Future<Output = bool>,
    {
        let mut retry_delay = std::time::Duration::from_millis(250);
        let mut reopened = false;
        loop {
            let mut sub = match Self::open(cfg, what, channel.clone(), stop).await {
                ListenerOpen::Connected(sub) => sub,
                ListenerOpen::Stopped => return ListenerExit::Stopped,
                ListenerOpen::NoPerm => return ListenerExit::NoPerm,
            };
            let connected_at = std::time::Instant::now();
            if reopened {
                metrics::counter!("rt_pubsub_reconnects_total", "listener" => what).increment(1);
            }
            if !on_event(ListenerEvent::Connected { reopened }).await {
                sub.quit().await;
                return ListenerExit::Stopped;
            }
            let mut closed = false;
            loop {
                let ev = tokio::select! {
                    _ = stop.changed() => break,
                    m = sub.recv() => match m {
                        Received::Message(text) => ListenerEvent::Message(text),
                        Received::Gap => ListenerEvent::Gap,
                        Received::Closed => {
                            closed = true;
                            break;
                        }
                    },
                };
                if !on_event(ev).await {
                    sub.quit().await;
                    return ListenerExit::Stopped;
                }
            }
            sub.quit().await;
            if !closed || *stop.borrow() {
                return ListenerExit::Stopped;
            }
            reopened = true;
            if connected_at.elapsed() >= std::time::Duration::from_secs(5) {
                retry_delay = std::time::Duration::from_millis(250);
            }
            tracing::warn!(
                what,
                retry_in_ms = retry_delay.as_millis() as u64,
                "pub/sub listener closed, reconnecting"
            );
            tokio::select! {
                _ = stop.changed() => return ListenerExit::Stopped,
                _ = tokio::time::sleep(retry_delay) => {}
            }
            retry_delay = (retry_delay * 2).min(std::time::Duration::from_secs(5));
        }
    }

    /// Convenience wrapper over [`Self::run`] for synchronous consumers (coalescing dirty-set
    /// readers in presence, locks, and drafts).
    pub async fn run_sync<F>(
        cfg: &ValkeyConfig,
        what: &'static str,
        channel: String,
        stop: &mut tokio::sync::watch::Receiver<bool>,
        mut on_event: F,
    ) -> ListenerExit
    where
        F: FnMut(ListenerEvent),
    {
        Self::run(cfg, what, channel, stop, |ev| {
            on_event(ev);
            std::future::ready(true)
        })
        .await
    }
}

impl Store {
    pub async fn connect(cfg: &ValkeyConfig) -> Result<Self, Error> {
        let pool = Builder::from_config(fred_config(cfg)?)
            .with_connection_config(|c| {
                c.connection_timeout = std::time::Duration::from_secs(2);
            })
            // Without it a command waits for Valkey's return (fred's default): the
            // browser's request goes unanswered and its connection handles nothing else.
            .with_performance_config(|p| p.default_command_timeout = COMMAND_TIMEOUT)
            .set_policy(reconnect_policy())
            .build_pool(cfg.pool_size.max(1))?;
        pool.init().await?;
        Ok(Self {
            pool,
            prefix: cfg.key_prefix.clone(),
        })
    }

    pub fn session_key(&self, hash: &str) -> String {
        format!("{}s:{hash}", self.prefix)
    }

    pub fn grant_key(&self, hash: &str, room: &Room) -> String {
        format!("{}g:{hash}:{room}", self.prefix)
    }

    pub fn prefix(&self) -> &str {
        &self.prefix
    }

    /// A connected client of the pool, or an error at once when Valkey is gone: a
    /// command would otherwise wait for its return (fred queues it until it reconnects),
    /// and the browser's connection would handle nothing else meanwhile.
    pub fn client(&self) -> Result<&Client, Error> {
        let c = self.pool.next_connected();
        if c.is_connected() {
            Ok(c)
        } else {
            Err(Error::new(ErrorKind::IO, "Valkey is unavailable"))
        }
    }

    /// Runs `f` on a connected client (see [`Store::client`]), for modules with their
    /// own keys (locks, drafts, status), recording `rt_valkey_duration_seconds`.
    pub async fn with<T, Fut>(
        &self,
        op: &'static str,
        f: impl FnOnce(Client) -> Fut,
    ) -> Result<T, Error>
    where
        Fut: std::future::Future<Output = Result<T, Error>>,
    {
        timed(op, async { f(self.client()?.clone()).await }).await
    }

    pub async fn ping(&self) -> Result<(), Error> {
        timed("ping", async {
            let _: String = self.client()?.ping(None).await?;
            Ok(())
        })
        .await
    }

    /// Waits until the command pool can talk to Valkey again (returns `false` on shutdown).
    /// Used after a pub/sub [`Received::Gap`] so resync reads do not race a command pool
    /// that is still reconnecting.
    pub async fn wait_ready(&self, stop: &mut tokio::sync::watch::Receiver<bool>) -> bool {
        let mut delay = std::time::Duration::from_millis(50);
        loop {
            if *stop.borrow() {
                return false;
            }
            let ping_ok = tokio::select! {
                biased;
                _ = stop.changed() => return false,
                res = self.ping() => res.is_ok(),
            };
            if ping_ok {
                return true;
            }
            tokio::select! {
                _ = stop.changed() => return false,
                _ = tokio::time::sleep(delay) => {}
            }
            delay = (delay * 2).min(std::time::Duration::from_secs(1));
        }
    }

    fn parse_session(h: HashMap<String, String>) -> Option<Session> {
        let uid = h
            .get("uid")
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&u| u > 0)?;
        Some(Session {
            uid,
            name: h.get("name").cloned().unwrap_or_default(),
            avatar: h.get("avatar").and_then(|a| Avatar::from_json(a)),
            groups: h
                .get("groups")
                .and_then(|g| serde_json::from_str::<Vec<u64>>(g).ok())
                .unwrap_or_default(),
            anon: h.get("anon").and_then(|a| Anon::from_json(a)),
            anon_view: h.get("anon_view").is_some_and(|v| v == "1"),
        })
    }

    pub async fn session(&self, hash: &str) -> Result<Option<Session>, Error> {
        timed("session", async {
            let h: HashMap<String, String> = self.client()?.hgetall(self.session_key(hash)).await?;
            Ok(Self::parse_session(h))
        })
        .await
    }

    /// Reads multiple candidate session hashes in a single Valkey pipeline (cookie-tossing fast path).
    pub async fn sessions(&self, hashes: &[String]) -> Result<Vec<Option<Session>>, Error> {
        match hashes {
            [] => Ok(vec![]),
            [only] => Ok(vec![self.session(only).await?]),
            many => {
                timed("session", async {
                    let client = self.client()?;
                    let pipe = client.pipeline();
                    for h in many {
                        let _: () = pipe.hgetall(self.session_key(h)).await?;
                    }
                    let res: Vec<HashMap<String, String>> = pipe.all().await?;
                    Ok(res.into_iter().map(Self::parse_session).collect())
                })
                .await
            }
        }
    }

    pub async fn grant(&self, hash: &str, room: &Room) -> Result<Option<Grant>, Error> {
        timed("grant", async {
            let h: HashMap<String, String> =
                self.client()?.hgetall(self.grant_key(hash, room)).await?;
            if h.is_empty() {
                return Ok(None);
            }
            Ok(Some(Grant::from_flags(
                h.into_iter().map(|(k, v)| (k, v == "1")),
            )))
        })
        .await
    }

    /// For each room, whether this session has a grant with `read=1`. One pipeline.
    pub async fn readable(&self, hash: &str, rooms: &[Room]) -> Result<Vec<bool>, Error> {
        if rooms.is_empty() {
            return Ok(vec![]);
        }
        timed("grant", async {
            let client = self.client()?;
            let pipe = client.pipeline();
            for r in rooms {
                let _: () = pipe.hget(self.grant_key(hash, r), "read").await?;
            }
            let res: Vec<Option<String>> = pipe.all().await?;
            Ok(res.into_iter().map(|v| v.as_deref() == Some("1")).collect())
        })
        .await
    }

    /// For each session hash, whether its key still exists. Pipelined in chunks.
    pub async fn sessions_alive(&self, hashes: &[String]) -> Result<Vec<bool>, Error> {
        if hashes.is_empty() {
            return Ok(vec![]);
        }
        timed("session", async {
            let mut out = Vec::with_capacity(hashes.len());
            for chunk in hashes.chunks(1000) {
                let client = self.client()?;
                let pipe = client.pipeline();
                for h in chunk {
                    let _: () = pipe.exists(self.session_key(h)).await?;
                }
                let res: Vec<i64> = pipe.all().await?;
                out.extend(res.into_iter().map(|n| n > 0));
            }
            Ok(out)
        })
        .await
    }

    // --- Presence: `rt:p:{room}` hash, one field per connection, field TTL ---------------

    pub fn presence_key(&self, room: &Room) -> String {
        format!("{}p:{room}", self.prefix)
    }

    /// Pub/sub channel on which the plugin publishes item events and notifications.
    pub fn events_channel(&self) -> String {
        format!("{}ev", self.prefix)
    }

    /// Pub/sub channel announcing presence changes to every instance.
    pub fn presence_channel(&self) -> String {
        format!("{}pc", self.prefix)
    }

    pub async fn presence_set(
        &self,
        room: &Room,
        conn: &str,
        entry: &str,
        ttl_secs: i64,
    ) -> Result<(), Error> {
        timed("presence", async {
            let key = self.presence_key(room);
            let client = self.client()?;
            let pipe = client.pipeline();
            let _: () = pipe.hset(&key, (conn, entry)).await?;
            let _: () = pipe.hexpire(&key, ttl_secs, None, conn).await?;
            let _: Vec<Value> = pipe.all().await?;
            Ok(())
        })
        .await
    }

    /// Pipelined `HSET` + `HEXPIRE` across multiple `(room, conn, entry_json)` writes in chunks of 200.
    pub async fn presence_set_many(
        &self,
        entries: &[(Room, String, String)],
        ttl_secs: i64,
    ) -> Result<(), Error> {
        if entries.is_empty() {
            return Ok(());
        }
        timed("presence", async {
            for chunk in entries.chunks(200) {
                let client = self.client()?;
                let pipe = client.pipeline();
                for (room, conn, entry) in chunk {
                    let key = self.presence_key(room);
                    let _: () = pipe.hset(&key, (conn.as_str(), entry.as_str())).await?;
                    let _: () = pipe.hexpire(&key, ttl_secs, None, conn.as_str()).await?;
                }
                let _: Vec<Value> = pipe.all().await?;
            }
            Ok(())
        })
        .await
    }

    pub async fn presence_del(&self, room: &Room, conn: &str) -> Result<(), Error> {
        timed("presence", async {
            let _: i64 = self.client()?.hdel(self.presence_key(room), conn).await?;
            Ok(())
        })
        .await
    }

    /// Raw entries (connection id → JSON); expired fields are already gone.
    pub async fn presence_list(&self, room: &Room) -> Result<HashMap<String, String>, Error> {
        timed("presence", async {
            self.client()?.hgetall(self.presence_key(room)).await
        })
        .await
    }

    /// Pipelined `HGETALL rt:p:{room}` for multiple rooms in chunks of 100.
    pub async fn presence_list_many(
        &self,
        rooms: &[Room],
    ) -> Result<Vec<HashMap<String, String>>, Error> {
        match rooms {
            [] => Ok(vec![]),
            [only] => Ok(vec![self.presence_list(only).await?]),
            many => {
                timed("presence", async {
                    let mut out = Vec::with_capacity(many.len());
                    for chunk in many.chunks(100) {
                        if chunk.len() == 1 {
                            out.push(self.client()?.hgetall(self.presence_key(&chunk[0])).await?);
                        } else {
                            let client = self.client()?;
                            let pipe = client.pipeline();
                            for room in chunk {
                                let _: () = pipe.hgetall(self.presence_key(room)).await?;
                            }
                            let res: Vec<HashMap<String, String>> = pipe.all().await?;
                            out.extend(res);
                        }
                    }
                    Ok(out)
                })
                .await
            }
        }
    }

    /// Refreshes the TTL of this instance's fields, one pipeline for all rooms.
    /// Returns any `(room, missing_conns)` for which `HEXPIRE` reported `-2` (missing field,
    /// e.g. after a Valkey restart or network partition longer than `presence_ttl_secs`).
    pub async fn presence_touch(
        &self,
        rooms: &[(Room, Vec<String>)],
        ttl_secs: i64,
    ) -> Result<Vec<(Room, Vec<String>)>, Error> {
        let active: Vec<&(Room, Vec<String>)> =
            rooms.iter().filter(|(_, c)| !c.is_empty()).collect();
        if active.is_empty() {
            return Ok(vec![]);
        }
        timed("presence", async {
            let mut missing = Vec::new();
            for chunk in active.chunks(500) {
                let client = self.client()?;
                let pipe = client.pipeline();
                for (room, conns) in chunk {
                    let _: () = pipe
                        .hexpire(self.presence_key(room), ttl_secs, None, conns.clone())
                        .await?;
                }
                let res: Vec<Vec<i64>> = pipe.all().await?;
                for ((room, conns), codes) in chunk.iter().zip(res) {
                    let expired: Vec<String> = conns
                        .iter()
                        .zip(codes)
                        .filter(|&(_, code)| code == -2)
                        .map(|(conn, _)| conn.clone())
                        .collect();
                    if !expired.is_empty() {
                        missing.push((room.clone(), expired));
                    }
                }
            }
            Ok(missing)
        })
        .await
    }

    pub async fn publish(&self, channel: &str, message: String) -> Result<(), Error> {
        timed("publish", async {
            let _: i64 = self.client()?.publish(channel, message).await?;
            Ok(())
        })
        .await
    }

    /// Pipelined `PUBLISH` of multiple messages to the same channel in chunks of 200.
    pub async fn publish_many(&self, channel: &str, messages: &[String]) -> Result<(), Error> {
        match messages {
            [] => Ok(()),
            [only] => self.publish(channel, only.clone()).await,
            many => {
                timed("publish", async {
                    for chunk in many.chunks(200) {
                        let client = self.client()?;
                        let pipe = client.pipeline();
                        for msg in chunk {
                            let _: () = pipe.publish(channel, msg.as_str()).await?;
                        }
                        let _: Vec<Value> = pipe.all().await?;
                    }
                    Ok(())
                })
                .await
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn disconnected() -> Self {
        let pool = Builder::default_centralized()
            .build_pool(1)
            .expect("test pool");
        Self {
            pool,
            prefix: "rt:".into(),
        }
    }
}

async fn timed<T>(op: &'static str, fut: impl std::future::Future<Output = T>) -> T {
    let start = std::time::Instant::now();
    let res = fut.await;
    metrics::histogram!("rt_valkey_duration_seconds", "op" => op)
        .record(start.elapsed().as_secs_f64());
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn listener_run_returns_stopped_immediately_when_already_stopped() {
        let cfg = ValkeyConfig::default();
        let (_tx, mut stop) = tokio::sync::watch::channel(true);
        let mut called = false;
        let exit = Listener::run_sync(&cfg, "test", "rt:test".into(), &mut stop, |_| {
            called = true;
        })
        .await;
        assert_eq!(exit, ListenerExit::Stopped);
        assert!(!called);
    }
}
