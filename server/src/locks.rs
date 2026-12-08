//! One editor at a time, per item and scope.
//!
//! - `fields` (step 4): the item's fields panel. Needs the grant flag `update`.
//! - `solution`: writing a solution. Needs `solve`. The plugin also refuses, in GLPI, a
//!   second solution while one is pending or accepted.
//!
//! - Valkey key `rt:l:{room}` (fields) or `rt:l:{room}:{scope}`: JSON [`Holder`] with a short
//!   TTL, renewed by the holder's client while it edits. Acquired and released atomically
//!   (Lua): a connection only ever renews or releases its own lock.
//! - Taking it from someone else (`force`) is allowed only when the holder's tab is
//!   inactive (presence) or gone.
//! - Channel `rt:lc`: "the lock of room X changed". Instances with local members re-read
//!   it and push `lock{room, scope, holder}` to them. Expiry is noticed by a short sweep.
//!
//! Locks are advisory, like presence: GLPI still accepts any authorized update.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use fred::prelude::*;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tokio::sync::{Notify, watch};
use tracing::{debug, warn};
use uuid::Uuid;

use crate::avatar::{Anon, Avatar};
use crate::config::Config;
use crate::events::Hub;
use crate::presence::{Entry, now};
use crate::protocol::{self, Room, ServerMsg};
use crate::store::{Grant, Listener, ListenerOpen, Received, Store};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, Default)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    #[default]
    Fields,
    Solution,
}

impl Scope {
    pub const ALL: [Scope; 2] = [Scope::Fields, Scope::Solution];

    /// Grant flag GLPI must have set for the session.
    pub fn right(self) -> &'static str {
        match self {
            Scope::Fields => "update",
            Scope::Solution => "solve",
        }
    }
}

/// Who edits.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Holder {
    /// Connection id (clients compare it with the `conn` of their `hello`).
    pub conn: String,
    pub id: u64,
    pub name: String,
    /// Unix seconds.
    pub since: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<Avatar>,
    /// Why the fields are held without being edited: an answer that changes the status
    /// (`solution`, `pending`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anon: Option<Anon>,
}

impl Holder {
    /// Returns a view of this holder with `anon` stripped (and applied when `anon_view` is true).
    pub fn for_view(&self, anon_view: bool) -> Self {
        let mut out = self.clone();
        if let Some(a) = out.anon.take()
            && anon_view
        {
            out.name = a.name;
            out.avatar = a.avatar;
        }
        out
    }
}

/// Reasons a fields lock may be taken for, besides editing the fields.
pub const REASONS: [&str; 2] = ["solution", "pending"];

/// Whether `grant` allows holding a lock for `(scope, reason)`.
/// Editing fields needs `update`; holding them for a solution needs `solve`;
/// holding them for a pending answer needs the right to add an answer AND a
/// technician-level right (prevents self-service requesters from locking fields).
pub fn can_hold_lock(grant: &Grant, scope: Scope, reason: Option<&str>) -> bool {
    match (scope, reason) {
        (Scope::Fields, Some("solution")) => grant.has("solve"),
        (Scope::Fields, Some("pending")) => {
            (grant.has("add_followup") || grant.has("add_task"))
                && (grant.has("update")
                    || grant.has("solve")
                    || grant.has("add_task")
                    || grant.has("see_private_followup"))
        }
        (Scope::Fields, Some(_)) | (Scope::Solution, Some(_)) => false,
        (_, None) => grant.has(scope.right()),
    }
}

/// Takes the lock, renews it (same connection, updating its reason) or returns the
/// current holder. ARGV: conn, holder JSON, force ("1"), ttl ms, expected_prev_conn (CAS on force).
/// Returns "1" or "0" (changed for the others or not) followed by the stored JSON.
const ACQUIRE: &str = r#"
local cur = redis.call('GET', KEYS[1])
if cur then
  local h = cjson.decode(cur)
  if ARGV[3] == '1' then
    if h.conn ~= ARGV[1] and h.conn ~= ARGV[5] then
      return '0' .. cur
    end
  else
    if h.conn ~= ARGV[1] then return '0' .. cur end
    local n = cjson.decode(ARGV[2])
    if h.reason ~= n.reason then
      h.reason = n.reason
      local v = cjson.encode(h)
      redis.call('SET', KEYS[1], v, 'PX', ARGV[4])
      return '1' .. v
    end
    redis.call('PEXPIRE', KEYS[1], ARGV[4])
    return '0' .. cur
  end
end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[4])
return '1' .. ARGV[2]
"#;

/// Releases the lock if this connection holds it. ARGV: conn.
const RELEASE: &str = r#"
local cur = redis.call('GET', KEYS[1])
if cur and cjson.decode(cur).conn == ARGV[1] then
  redis.call('DEL', KEYS[1])
  return 1
end
return 0
"#;

#[derive(Serialize, Deserialize)]
struct Changed {
    room: String,
    #[serde(default)]
    scope: Scope,
    from: String,
}

#[derive(Debug, PartialEq, Eq)]
enum Known {
    /// Last lock state broadcast to every local room member.
    Broadcast(Option<Box<Holder>>),
    /// Observed via a per-connection `state()` read; must be swept for TTL expiry without
    /// suppressing the next `refresh()` broadcast to already-subscribed local members.
    Seeded,
}

pub struct Locks {
    store: Store,
    hub: Arc<Hub>,
    instance: String,
    ttl_ms: u64,
    /// Last state pushed per local room and scope, to push only changes.
    known: Mutex<HashMap<(Room, Scope), Known>>,
    /// Per-room weak lock serializing `refresh` even across empty -> re-join transitions
    /// without ever leaking entries once no refresh is active.
    refresh_locks: RefreshLocks,
}

/// Per-room weak async mutex serializing refreshes even across empty -> re-join
/// transitions without leaking entries once no refresh is active.
#[derive(Default)]
pub(crate) struct RefreshLocks(Mutex<HashMap<Room, Weak<tokio::sync::Mutex<()>>>>);

struct RefreshCleanup<'a> {
    map: &'a Mutex<HashMap<Room, Weak<tokio::sync::Mutex<()>>>>,
    room: Room,
}

impl Drop for RefreshCleanup<'_> {
    fn drop(&mut self) {
        let mut map = self.map.lock().expect("refresh locks poisoned");
        if map.get(&self.room).is_some_and(|w| w.strong_count() == 0) {
            map.remove(&self.room);
        }
    }
}

pub(crate) struct RefreshGuard<'a> {
    owned: Option<tokio::sync::OwnedMutexGuard<()>>,
    cleanup: Option<RefreshCleanup<'a>>,
}

impl Drop for RefreshGuard<'_> {
    fn drop(&mut self) {
        // Drop the OwnedMutexGuard (and its Arc) BEFORE cleanup so strong_count() hits 0.
        self.owned.take();
        self.cleanup.take();
    }
}

impl RefreshLocks {
    pub(crate) async fn lock(&self, room: &Room) -> RefreshGuard<'_> {
        // Declared BEFORE the inner lock future so cancellation while awaiting still drops
        // the Arc before RefreshCleanup inspects strong_count().
        let mut cleanup = Some(RefreshCleanup {
            map: &self.0,
            room: room.clone(),
        });
        let owned = {
            let lock = {
                let mut map = self.0.lock().expect("refresh locks poisoned");
                if let Some(existing) = map.get(room).and_then(Weak::upgrade) {
                    existing
                } else {
                    let fresh = Arc::new(tokio::sync::Mutex::new(()));
                    map.insert(room.clone(), Arc::downgrade(&fresh));
                    fresh
                }
            };
            lock.lock_owned().await
        };
        RefreshGuard {
            owned: Some(owned),
            cleanup: cleanup.take(),
        }
    }

    #[cfg(test)]
    pub(crate) fn is_empty(&self) -> bool {
        self.0.lock().expect("refresh locks poisoned").is_empty()
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum LockError {
    /// Valkey unavailable.
    Unavailable,
}

impl Locks {
    pub fn new(store: Store, hub: Arc<Hub>, ttl_secs: u64) -> Arc<Self> {
        Arc::new(Self {
            store,
            hub,
            instance: Uuid::new_v4().to_string(),
            ttl_ms: ttl_secs.max(1) * 1000,
            known: Mutex::default(),
            refresh_locks: RefreshLocks::default(),
        })
    }

    pub fn ttl_secs(&self) -> u64 {
        self.ttl_ms / 1000
    }

    fn key(&self, room: &Room, scope: Scope) -> String {
        match scope {
            Scope::Fields => format!("{}l:{room}", self.store.prefix()),
            Scope::Solution => format!("{}l:{room}:solution", self.store.prefix()),
        }
    }

    fn channel(&self) -> String {
        format!("{}lc", self.store.prefix())
    }

    pub async fn holder(&self, room: &Room, scope: Scope) -> Result<Option<Holder>, LockError> {
        let raw: Option<String> = self
            .store
            .with(
                "lock",
                |c| async move { c.get(self.key(room, scope)).await },
            )
            .await
            .map_err(|_| LockError::Unavailable)?;
        Ok(raw.and_then(|r| serde_json::from_str(&r).ok()))
    }

    /// Takes or renews the lock. With `force`, takes it from a holder whose tab is
    /// inactive or gone (compare-and-swap on the observed previous holder to prevent TOCTOU
    /// takeover of a newly-active holder). Returns the holder afterwards (us, or whoever keeps it).
    pub async fn acquire(
        &self,
        room: &Room,
        scope: Scope,
        me: Holder,
        force: bool,
    ) -> Result<Option<Holder>, LockError> {
        let expected_prev = if force {
            self.takeover_target(room, scope, &me.conn).await
        } else {
            None
        };
        let (force_flag, prev_conn) = match expected_prev {
            Some(Some(prev)) => ("1", prev),
            Some(None) => ("0", String::new()),
            None => ("0", String::new()),
        };
        let me_conn = me.conn.clone();
        let json = serde_json::to_string(&me).expect("holder serializes");
        let cur: String = self
            .store
            .with("lock", |c| async move {
                c.eval(
                    ACQUIRE,
                    self.key(room, scope),
                    vec![
                        me.conn.clone(),
                        json.clone(),
                        force_flag.to_string(),
                        self.ttl_ms.to_string(),
                        prev_conn.clone(),
                    ],
                )
                .await
            })
            .await
            .map_err(|e| {
                warn!(error = %e, %room, "locks: acquire failed");
                LockError::Unavailable
            })?;
        // Newly taken, or its reason changed: everyone must know.
        let (changed, stored) = cur.split_at(cur.len().min(1));
        let scope_label = match scope {
            Scope::Fields => "fields",
            Scope::Solution => "solution",
        };
        let ours = serde_json::from_str::<Holder>(stored).is_ok_and(|h| h.conn == me_conn);
        let result = match (changed == "1", ours) {
            (true, _) => "taken",
            (false, true) => "renewed",
            (false, false) => "busy",
        };
        metrics::counter!("rt_locks_total", "scope" => scope_label, "result" => result)
            .increment(1);
        if changed == "1" {
            self.changed(room, scope).await;
        }
        Ok(serde_json::from_str(stored).ok())
    }

    /// Releases the lock if `conn` holds it, propagating Valkey errors so callers can retry.
    pub async fn try_release(
        &self,
        room: &Room,
        scope: Scope,
        conn: &str,
    ) -> Result<bool, LockError> {
        let res: i64 = self
            .store
            .with("lock", |c| async move {
                c.eval(RELEASE, self.key(room, scope), vec![conn.to_string()])
                    .await
            })
            .await
            .map_err(|e| {
                warn!(error = %e, %room, "locks: release failed");
                LockError::Unavailable
            })?;
        if res == 1 {
            self.changed(room, scope).await;
            Ok(true)
        } else {
            Ok(false)
        }
    }

    /// Releases the lock if `conn` holds it (unlock, leaving the room, disconnection).
    pub async fn release(&self, room: &Room, scope: Scope, conn: &str) {
        let _ = self.try_release(room, scope, conn).await;
    }

    /// Releases every scope held by `conn` on the room.
    pub async fn release_all(&self, room: &Room, conn: &str) {
        for scope in Scope::ALL {
            self.release(room, scope, conn).await;
        }
    }

    /// Releases a lock held by `conn` on `(room, scope)` if `grant` no longer authorizes it.
    /// Propagates Valkey errors so callers can schedule a retry instead of leaving an
    /// unauthorized lock pinned until its TTL expires.
    pub async fn release_if_unauthorized(
        &self,
        room: &Room,
        scope: Scope,
        conn: &str,
        grant: &Grant,
    ) -> Result<(), LockError> {
        match scope {
            Scope::Solution => {
                if !can_hold_lock(grant, Scope::Solution, None) {
                    self.try_release(room, Scope::Solution, conn).await?;
                }
            }
            Scope::Fields => {
                let any_fields = can_hold_lock(grant, Scope::Fields, None)
                    || can_hold_lock(grant, Scope::Fields, Some("solution"))
                    || can_hold_lock(grant, Scope::Fields, Some("pending"));
                if !any_fields {
                    self.try_release(room, Scope::Fields, conn).await?;
                    return Ok(());
                }
                if let Some(h) = self.holder(room, Scope::Fields).await?
                    && h.conn == conn
                    && !can_hold_lock(grant, Scope::Fields, h.reason.as_deref())
                {
                    self.try_release(room, Scope::Fields, conn).await?;
                }
            }
        }
        Ok(())
    }

    /// If the current holder's tab is inactive or gone, returns `Some(Some(prev_conn))` for
    /// atomic CAS takeover; `Some(None)` if unlocked; `None` if active or already held by `me`
    /// (so same-connection renewals take the renewal path without overwriting `since`).
    async fn takeover_target(&self, room: &Room, scope: Scope, me: &str) -> Option<Option<String>> {
        let Ok(Some(h)) = self.holder(room, scope).await else {
            return Some(None);
        };
        if h.conn == me {
            return None;
        }
        let inactive_or_gone = match self.store.presence_list(room).await {
            Ok(entries) => match entries.get(&h.conn) {
                Some(raw) => serde_json::from_str::<Entry>(raw).is_ok_and(|e| !e.active),
                None => true, // left the item
            },
            Err(_) => false,
        };
        inactive_or_gone.then_some(Some(h.conn))
    }

    /// Re-reads the lock locally, then tells the other instances.
    async fn changed(&self, room: &Room, scope: Scope) {
        self.refresh(room, scope).await;
        let msg = serde_json::to_string(&Changed {
            room: room.to_string(),
            scope,
            from: self.instance.clone(),
        })
        .expect("serializes");
        if let Err(e) = self.store.publish(&self.channel(), msg).await {
            warn!(error = %e, "locks: cannot publish change");
        }
    }

    /// Pushes the current holder to local members if it changed.
    pub async fn refresh(&self, room: &Room, scope: Scope) {
        if !self.hub.has_room(room) {
            self.forget(room);
            return;
        }
        let _guard = self.refresh_locks.lock(room).await;
        let Ok(holder) = self.holder(room, scope).await else {
            return;
        };
        {
            let mut known = self.known.lock().expect("locks poisoned");
            if !self.hub.has_room(room) {
                known.retain(|(r, _), _| r != room);
                return;
            }
            let k = (room.clone(), scope);
            if matches!(known.get(&k), Some(Known::Broadcast(prev)) if prev.as_deref() == holder.as_ref())
            {
                return;
            }
            known.insert(k, Known::Broadcast(holder.clone().map(Box::new)));
        }
        self.hub.broadcast_pair(room, |anon_view| {
            protocol::encode(
                &ServerMsg::Lock {
                    room: room.to_string(),
                    scope,
                    holder: holder.as_ref().map(|h| h.for_view(anon_view)),
                },
                None,
            )
        });
    }

    /// The state of one scope, for a reply or a connection that just joined.
    /// Marks the scope as `Known::Seeded` when a lock is held so `sweep` notices TTL expiry
    /// even if another instance wrote the lock before this instance joined the room, without
    /// suppressing the next `refresh()` broadcast to already-subscribed local members.
    pub async fn state(&self, room: &Room, scope: Scope) -> Option<ServerMsg> {
        let holder = self.holder(room, scope).await.ok()?;
        if holder.is_some() {
            let mut known = self.known.lock().expect("locks poisoned");
            if self.hub.has_room(room) {
                known.entry((room.clone(), scope)).or_insert(Known::Seeded);
            }
        }
        Some(ServerMsg::Lock {
            room: room.to_string(),
            scope,
            holder,
        })
    }

    /// Forgets rooms without local members.
    pub fn forget(&self, room: &Room) {
        self.known
            .lock()
            .expect("locks poisoned")
            .retain(|(r, _), _| r != room);
    }

    /// Notices locks that expired (holder crashed or stopped renewing).
    pub async fn sweep(self: Arc<Self>, every: Duration, mut stop: watch::Receiver<bool>) {
        let mut tick = tokio::time::interval(every);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = tick.tick() => {}
                _ = stop.changed() => return,
            }
            let held: Vec<(Room, Scope)> = self
                .known
                .lock()
                .expect("locks poisoned")
                .iter()
                .filter(|(_, h)| matches!(h, Known::Broadcast(Some(_)) | Known::Seeded))
                .map(|(k, _)| k.clone())
                .collect();
            if held.is_empty() {
                continue;
            }
            tokio::select! {
                _ = stop.changed() => return,
                _ = futures_util::stream::iter(held)
                    .for_each_concurrent(16, |(room, scope)| {
                        let this = Arc::clone(&self);
                        async move { this.refresh(&room, scope).await }
                    }) => {}
            }
        }
    }

    /// Reacts to lock changes made through other instances.
    /// Pub/sub ingestion is decoupled from Valkey refreshes via a coalescing dirty set so
    /// `sub.rx` is always drained without lagging under bursts or reconnect gaps.
    pub async fn listen(self: Arc<Self>, cfg: Arc<Config>, stop: watch::Receiver<bool>) {
        let dirty: Arc<Mutex<HashSet<(Room, Scope)>>> = Arc::default();
        let gap = Arc::new(AtomicBool::new(false));
        let done = Arc::new(AtomicBool::new(false));
        let notify = Arc::new(Notify::new());

        let reader =
            {
                let this = Arc::clone(&self);
                let cfg = Arc::clone(&cfg);
                let mut stop = stop.clone();
                let dirty = Arc::clone(&dirty);
                let gap = Arc::clone(&gap);
                let done = Arc::clone(&done);
                let notify = Arc::clone(&notify);
                async move {
                    let channel = this.channel();
                    let mut retry_delay = Duration::from_millis(250);
                    let mut reopened = false;
                    loop {
                        let mut sub =
                            match Listener::open(&cfg.valkey, "locks", channel.clone(), &mut stop)
                                .await
                            {
                                ListenerOpen::Connected(sub) => sub,
                                ListenerOpen::Stopped | ListenerOpen::NoPerm => break,
                            };
                        let connected_at = std::time::Instant::now();
                        if reopened {
                            metrics::counter!("rt_pubsub_reconnects_total", "listener" => "locks")
                                .increment(1);
                            gap.store(true, Ordering::Release);
                            notify.notify_one();
                        }
                        let mut closed = false;
                        loop {
                            let text = tokio::select! {
                                _ = stop.changed() => break,
                                m = sub.recv() => match m {
                                    Received::Message(text) => text,
                                    Received::Gap => {
                                        gap.store(true, Ordering::Release);
                                        notify.notify_one();
                                        continue;
                                    }
                                    Received::Closed => {
                                        closed = true;
                                        break;
                                    }
                                },
                            };
                            let Ok(c) = serde_json::from_str::<Changed>(&text) else {
                                continue;
                            };
                            if c.from == this.instance {
                                continue;
                            }
                            let Some(room) = Room::parse(&c.room, &cfg.security.allowed_itemtypes)
                            else {
                                continue;
                            };
                            if this.hub.has_room(&room) {
                                debug!(%room, "locks: remote change");
                                dirty
                                    .lock()
                                    .expect("locks dirty poisoned")
                                    .insert((room, c.scope));
                                notify.notify_one();
                            }
                        }
                        sub.quit().await;
                        if !closed || *stop.borrow() {
                            break;
                        }
                        reopened = true;
                        if connected_at.elapsed() >= Duration::from_secs(5) {
                            retry_delay = Duration::from_millis(250);
                        }
                        warn!(
                            retry_in_ms = retry_delay.as_millis() as u64,
                            "locks listener closed, reconnecting"
                        );
                        tokio::select! {
                            _ = stop.changed() => break,
                            _ = tokio::time::sleep(retry_delay) => {}
                        }
                        retry_delay = (retry_delay * 2).min(Duration::from_secs(5));
                    }
                    done.store(true, Ordering::Release);
                    notify.notify_one();
                }
            };

        let worker = {
            let this = Arc::clone(&self);
            let mut stop = stop;
            async move {
                loop {
                    if *stop.borrow() {
                        return;
                    }
                    let had_gap = gap.swap(false, Ordering::AcqRel);
                    if had_gap {
                        if !this.store.wait_ready(&mut stop).await {
                            return;
                        }
                        let mut d = dirty.lock().expect("locks dirty poisoned");
                        for room in this.hub.rooms() {
                            for scope in Scope::ALL {
                                d.insert((room.clone(), scope));
                            }
                        }
                    }
                    let batch: Vec<(Room, Scope)> = {
                        let mut d = dirty.lock().expect("locks dirty poisoned");
                        d.drain().collect()
                    };
                    if !batch.is_empty() {
                        tokio::select! {
                            _ = stop.changed() => return,
                            _ = futures_util::stream::iter(batch)
                                .for_each_concurrent(16, |(room, scope)| {
                                    let this = Arc::clone(&this);
                                    async move { this.refresh(&room, scope).await }
                                }) => {}
                        }
                        continue;
                    }
                    if done.load(Ordering::Acquire) || *stop.borrow() {
                        return;
                    }
                    tokio::select! {
                        _ = stop.changed() => return,
                        _ = notify.notified() => {}
                    }
                }
            }
        };

        tokio::join!(reader, worker);
    }
}

/// Holder description for a connection.
pub fn holder(
    conn: Uuid,
    uid: u64,
    name: &str,
    avatar: Option<Avatar>,
    anon: Option<Anon>,
) -> Holder {
    Holder {
        conn: conn.to_string(),
        id: uid,
        name: name.to_string(),
        since: now(),
        avatar,
        reason: None,
        anon,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::Registry;
    use crate::store::Grant;
    use tokio::sync::mpsc;

    #[tokio::test]
    async fn refresh_cleans_up_refresh_locks_entry() {
        let registry = Registry::new(10, 100);
        let hub = Hub::new(registry);
        let locks = Locks::new(Store::disconnected(), Arc::clone(&hub), 30);
        let room = Room::parse("Ticket:42", &["Ticket".into()]).unwrap();
        let (tx, _rx) = mpsc::channel(4);
        hub.join(&room, Uuid::new_v4(), tx, Grant::default());

        locks.refresh(&room, Scope::Fields).await;

        assert!(
            locks.refresh_locks.is_empty(),
            "refresh_locks leaked an entry after refresh() returned"
        );
    }

    #[tokio::test]
    async fn refresh_locks_cleans_up_after_concurrent_and_cancelled_waiters() {
        use std::future::Future;
        use std::task::{Context, Poll, Waker};

        let locks = Arc::new(RefreshLocks::default());
        let room = Room::parse("Ticket:43", &["Ticket".into()]).unwrap();

        // 1. Sole remaining waiter cancelled while parked on `lock_owned().await`:
        //    proves `cleanup` drops AFTER the inner `lock` future drops the last `Arc`.
        let first = locks.lock(&room).await;
        let mut parked = Box::pin(locks.lock(&room));
        let mut cx = Context::from_waker(Waker::noop());
        assert!(
            matches!(parked.as_mut().poll(&mut cx), Poll::Pending),
            "waiter must park behind `first`"
        );
        // Dropping `first` leaves `parked` as the sole `Arc` owner (strong_count == 1).
        drop(first);
        assert!(
            !locks.is_empty(),
            "entry stays while parked waiter still owns the Arc"
        );
        // Dropping `parked` without polling it again must drop strong_count 1 -> 0 and clean up.
        drop(parked);
        assert!(
            locks.is_empty(),
            "cancelled waiter dropping last Arc must remove the refresh_locks entry"
        );

        // 2. Concurrent waiter completing normally after `first` drops.
        let first = locks.lock(&room).await;
        let waiter = {
            let locks = Arc::clone(&locks);
            let room = room.clone();
            tokio::spawn(async move {
                let _g = locks.lock(&room).await;
            })
        };
        drop(first);
        waiter.await.unwrap();
        assert!(
            locks.is_empty(),
            "refresh_locks must be empty after concurrent waiter finishes"
        );
    }

    #[tokio::test]
    async fn release_if_unauthorized_propagates_valkey_unavailable() {
        let registry = Registry::new(10, 100);
        let hub = Hub::new(registry);
        let locks = Locks::new(Store::disconnected(), Arc::clone(&hub), 30);
        let room = Room::parse("Ticket:44", &["Ticket".into()]).unwrap();
        let read_only = Grant::from_flags([("read".into(), true)]);
        let partial_pending = Grant::from_flags([
            ("read".into(), true),
            ("add_followup".into(), true),
            ("see_private_followup".into(), true),
        ]);

        assert_eq!(
            locks
                .release_if_unauthorized(&room, Scope::Fields, "c1", &read_only)
                .await,
            Err(LockError::Unavailable),
            "fields release failure must propagate so caller retries downgrade enforcement"
        );
        assert_eq!(
            locks
                .release_if_unauthorized(&room, Scope::Fields, "c1", &partial_pending)
                .await,
            Err(LockError::Unavailable),
            "fields holder lookup failure on partial grant must propagate for retry"
        );
        assert_eq!(
            locks
                .release_if_unauthorized(&room, Scope::Solution, "c1", &read_only)
                .await,
            Err(LockError::Unavailable),
            "solution release failure must propagate so caller retries downgrade enforcement"
        );
    }
}
