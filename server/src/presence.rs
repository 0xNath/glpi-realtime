//! Who is looking at which item, across every server instance.
//!
//! - Valkey hash `rt:p:{room}`: one field per connection (`conn id` → JSON entry) with a
//!   field TTL. Live instances refresh their fields every `heartbeat`; the fields of a
//!   crashed instance expire on their own.
//! - Channel `rt:pc`: "room X changed". Every instance with local members in X re-reads the
//!   hash and pushes the new list to them.
//! - Clients always receive the full list of users (one entry per user, whatever the number
//!   of tabs), only when it changes. A joining connection always gets it.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::ws::Message;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tokio::sync::{Notify, mpsc, watch};
use tracing::{debug, warn};
use uuid::Uuid;

use crate::avatar::{Anon, Avatar};
use crate::config::Config;
use crate::locks::RefreshLocks;
use crate::protocol::{self, ByeReason, Room, ServerMsg};
use crate::registry::Registry;
use crate::store::{Listener, ListenerOpen, Received, Store};

/// Stored in Valkey, one per connection.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Entry {
    pub uid: u64,
    pub name: String,
    /// Unix seconds.
    pub since: u64,
    /// The tab is visible, focused and recently used.
    #[serde(default = "yes")]
    pub active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<Avatar>,
    /// Answer being written in the timeline (`followup`, `solution`...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub composing: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anon: Option<Anon>,
    /// Bitmask of draft kinds this connection's grant allows (internal cross-instance handoff check).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_kinds: Option<u8>,
}

/// Kinds of answers a client may announce.
pub const COMPOSE_KINDS: [&str; 5] = ["followup", "task", "solution", "validation", "document"];

/// Hard cap on users included in a single `Presence` frame so major-incident rooms with
/// thousands of viewers can never exceed the WebSocket write buffer ceiling.
pub const MAX_PRESENCE_USERS: usize = 250;

fn yes() -> bool {
    true
}

/// Sent to clients, one per user.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PresenceUser {
    pub id: u64,
    pub name: String,
    pub since: u64,
    /// Active on at least one of their tabs.
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar: Option<Avatar>,
    /// What they are writing in the timeline, on any of their tabs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub composing: Option<String>,
    /// Applied for self-service viewers when agents are anonymized (see avatar::anonymize).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anon: Option<Anon>,
}

#[derive(Serialize, Deserialize)]
struct Changed {
    room: String,
    from: String,
}

struct LocalMember {
    tx: mpsc::Sender<Message>,
    anon_view: Arc<AtomicBool>,
    /// Last serialized [`Entry`] written to Valkey, re-inserted on heartbeat if Valkey lost it.
    entry_json: String,
    /// True while awaiting `regrant`: presence frames are withheld until the grant is renewed.
    stale: bool,
}

struct LocalWatcher {
    tx: mpsc::Sender<Message>,
    anon_view: Arc<AtomicBool>,
}

#[derive(Default)]
struct LocalRoom {
    members: HashMap<Uuid, LocalMember>,
    /// Connections that only look at the list (search results): they receive the list but
    /// are not in it.
    watchers: HashMap<Uuid, LocalWatcher>,
    last_sent: Option<Vec<PresenceUser>>,
}

type PresenceTargets = Vec<(Uuid, mpsc::Sender<Message>, bool)>;

impl LocalRoom {
    fn is_empty(&self) -> bool {
        self.members.is_empty() && self.watchers.is_empty()
    }

    /// Connections that should receive a presence update: non-stale members plus
    /// watchers who are NOT already in `self.members` (prevents duplicate frames and
    /// prevents a stale member from receiving updates through a concurrent watch).
    fn delivery_targets(&self, changed: bool, force: Option<Uuid>) -> PresenceTargets {
        self.members
            .iter()
            .filter(|(_, m)| !m.stale)
            .map(|(id, m)| (*id, &m.tx, m.anon_view.load(Ordering::Acquire)))
            .chain(
                self.watchers
                    .iter()
                    .filter(|(id, _)| !self.members.contains_key(id))
                    .map(|(id, w)| (*id, &w.tx, w.anon_view.load(Ordering::Acquire))),
            )
            .filter(|(id, _, _)| changed || Some(*id) == force)
            .map(|(id, tx, anon)| (id, tx.clone(), anon))
            .collect()
    }
}

pub struct Presence {
    store: Store,
    registry: Arc<Registry>,
    instance: String,
    ttl_secs: i64,
    rooms: Mutex<HashMap<Room, LocalRoom>>,
    /// Serializes refreshes per room across empty -> re-join transitions without leaking entries.
    refresh_locks: RefreshLocks,
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// One entry per user: earliest arrival, ordered by arrival then id.
/// Deterministic regardless of Valkey hash iteration order: preserves anonymization if ANY
/// connection requires it and picks the lexicographically smallest composing kind.
pub fn aggregate(entries: impl IntoIterator<Item = Entry>) -> Vec<PresenceUser> {
    let mut sorted: Vec<Entry> = entries.into_iter().collect();
    sorted.sort_by(|a, b| {
        a.uid
            .cmp(&b.uid)
            .then_with(|| a.since.cmp(&b.since))
            .then_with(|| a.composing.cmp(&b.composing))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.anon.cmp(&b.anon))
            .then_with(|| a.avatar.cmp(&b.avatar))
    });
    let mut by_uid: HashMap<u64, PresenceUser> = HashMap::new();
    for e in sorted {
        by_uid
            .entry(e.uid)
            .and_modify(|u| {
                u.since = u.since.min(e.since);
                u.active |= e.active;
                if u.avatar.is_none() && e.avatar.is_some() {
                    u.avatar.clone_from(&e.avatar);
                }
                if u.anon.is_none() && e.anon.is_some() {
                    u.anon.clone_from(&e.anon);
                }
                match (&u.composing, &e.composing) {
                    (None, Some(c)) => u.composing = Some(c.clone()),
                    (Some(cur), Some(c)) if c < cur => u.composing = Some(c.clone()),
                    _ => {}
                }
            })
            .or_insert(PresenceUser {
                id: e.uid,
                name: e.name,
                since: e.since,
                active: e.active,
                avatar: e.avatar,
                composing: e.composing,
                anon: e.anon,
            });
    }
    let mut users: Vec<_> = by_uid.into_values().collect();
    if users.len() > MAX_PRESENCE_USERS {
        // Prioritize composing users, then active users, then earliest arrival before capping.
        users.sort_by_key(|u| (u.composing.is_none(), !u.active, u.since, u.id));
        users.truncate(MAX_PRESENCE_USERS);
    }
    users.sort_by_key(|u| (u.since, u.id));
    users
}

impl Presence {
    pub fn new(store: Store, registry: Arc<Registry>, ttl_secs: u64) -> Arc<Self> {
        Arc::new(Self {
            store,
            registry,
            instance: Uuid::new_v4().to_string(),
            ttl_secs: ttl_secs.max(1) as i64,
            rooms: Mutex::new(HashMap::new()),
            refresh_locks: RefreshLocks::default(),
        })
    }

    fn rooms(&self) -> MutexGuard<'_, HashMap<Room, LocalRoom>> {
        self.rooms.lock().expect("presence poisoned")
    }

    pub async fn join(
        &self,
        room: &Room,
        conn: Uuid,
        entry: Entry,
        tx: mpsc::Sender<Message>,
        anon_view: Arc<AtomicBool>,
    ) {
        let json = serde_json::to_string(&entry).expect("entry serializes");
        self.rooms()
            .entry(room.clone())
            .or_default()
            .members
            .insert(
                conn,
                LocalMember {
                    tx,
                    anon_view,
                    entry_json: json.clone(),
                    stale: false,
                },
            );
        self.record_json(room, conn, &json).await;
        self.announce(room).await;
        self.refresh(room, Some(conn)).await;
    }

    /// Marks a member stale while a `regrant` is pending (suppresses presence pushes to it).
    pub fn set_stale(&self, room: &Room, conn: Uuid, stale: bool) {
        if let Some(m) = self
            .rooms()
            .get_mut(room)
            .and_then(|r| r.members.get_mut(&conn))
        {
            m.stale = stale;
        }
    }

    /// Replaces the entry of a connection across multiple rooms in a single Valkey pipeline
    /// (used by `activity` transitions and session-fact updates).
    pub async fn update_many(&self, updates: Vec<(Room, Entry)>, conn: Uuid) {
        if updates.is_empty() {
            return;
        }
        if updates.len() == 1 {
            let (room, entry) = updates.into_iter().next().expect("single");
            self.update(&room, conn, entry).await;
            return;
        }
        let conn_str = conn.to_string();
        let mut writes: Vec<(Room, String, String)> = Vec::with_capacity(updates.len());
        {
            let mut rooms = self.rooms();
            for (room, entry) in updates {
                if let Some(m) = rooms.get_mut(&room).and_then(|r| r.members.get_mut(&conn)) {
                    let json = serde_json::to_string(&entry).expect("entry serializes");
                    m.entry_json.clone_from(&json);
                    writes.push((room, conn_str.clone(), json));
                }
            }
        }
        if writes.is_empty() {
            return;
        }
        if let Err(e) = self.store.presence_set_many(&writes, self.ttl_secs).await {
            warn!(error = %e, rooms = writes.len(), "presence: cannot record batched entries");
            return;
        }
        let updated_rooms: Vec<Room> = writes.into_iter().map(|(r, _, _)| r).collect();
        self.announce_many(&updated_rooms).await;
        futures_util::stream::iter(updated_rooms)
            .for_each_concurrent(16, |room| async move {
                self.refresh(&room, None).await;
            })
            .await;
    }

    /// Replaces the entry of a connection already in the room (activity / composing / grant change).
    pub async fn update(&self, room: &Room, conn: Uuid, entry: Entry) {
        self.update_inner(room, conn, entry, false).await;
    }

    /// Clears a pending `regrant` stale flag, updates the entry, and pushes the current list
    /// to `conn` even if the room list did not change during the `regrant` window.
    pub async fn resume(&self, room: &Room, conn: Uuid, entry: Entry) {
        self.update_inner(room, conn, entry, true).await;
    }

    async fn update_inner(&self, room: &Room, conn: Uuid, entry: Entry, clear_stale: bool) {
        let json = serde_json::to_string(&entry).expect("entry serializes");
        let present = {
            let mut rooms = self.rooms();
            if let Some(m) = rooms.get_mut(room).and_then(|r| r.members.get_mut(&conn)) {
                m.entry_json.clone_from(&json);
                if clear_stale {
                    m.stale = false;
                }
                true
            } else {
                false
            }
        };
        if !present {
            return;
        }
        if !self.record_json(room, conn, &json).await {
            if clear_stale {
                self.refresh(room, Some(conn)).await;
            }
            return;
        }
        self.announce(room).await;
        self.refresh(room, clear_stale.then_some(conn)).await;
    }

    /// Writes this connection's JSON entry, with the field TTL the heartbeat renews.
    async fn record_json(&self, room: &Room, conn: Uuid, json: &str) -> bool {
        let res = self
            .store
            .presence_set(room, &conn.to_string(), json, self.ttl_secs)
            .await;
        if let Err(e) = &res {
            warn!(error = %e, %room, "presence: cannot record entry");
        }
        res.is_ok()
    }

    /// Synchronously removes `conn` from local room state without awaiting Valkey.
    pub fn detach_local(&self, room: &Room, conn: Uuid) {
        self.remove(room, |r| r.members.remove(&conn));
    }

    /// Deletes `conn` from Valkey presence and announces the departure. When
    /// `broadcast_local` is true and the room is still followed locally, refreshes local peers.
    pub async fn cleanup_remote(&self, room: &Room, conn: Uuid, broadcast_local: bool) {
        if let Err(e) = self.store.presence_del(room, &conn.to_string()).await {
            warn!(error = %e, %room, "presence: cannot record leave");
            return;
        }
        self.announce(room).await;
        if broadcast_local && self.has_room(room) {
            self.refresh(room, None).await;
        }
    }

    pub async fn leave(&self, room: &Room, conn: Uuid) {
        self.detach_local(room, conn);
        self.cleanup_remote(room, conn, true).await;
    }

    /// Follows a batch of rooms' lists without being in them (list pages). Serves cached
    /// rooms with zero Valkey calls and pipelines `HGETALL` for uncached rooms, serializing
    /// every per-room `last_sent` / `send_presence` step behind `refresh_locks` so frames are
    /// never delivered out of order against concurrent `refresh()` calls.
    pub async fn watch_many(
        &self,
        rooms_to_watch: &[Room],
        conn: Uuid,
        tx: mpsc::Sender<Message>,
        anon_view: Arc<AtomicBool>,
    ) {
        if rooms_to_watch.is_empty() {
            return;
        }
        let mut cached_rooms: Vec<Room> = Vec::new();
        let mut uncached: Vec<Room> = Vec::new();
        {
            let mut rooms = self.rooms();
            for room in rooms_to_watch {
                let entry = rooms.entry(room.clone()).or_default();
                entry.watchers.insert(
                    conn,
                    LocalWatcher {
                        tx: tx.clone(),
                        anon_view: Arc::clone(&anon_view),
                    },
                );
                // Already a member of this room: avoid sending a duplicate Presence frame.
                if entry.members.contains_key(&conn) {
                    continue;
                }
                if entry.last_sent.is_some() {
                    cached_rooms.push(room.clone());
                } else {
                    uncached.push(room.clone());
                }
            }
        }
        for room in cached_rooms {
            let _guard = self.refresh_locks.lock(&room).await;
            let payload: Option<(Vec<PresenceUser>, PresenceTargets)> = {
                let rooms = self.rooms();
                rooms.get(&room).and_then(|r| {
                    let users = r.last_sent.as_ref()?.clone();
                    let targets = r.delivery_targets(false, Some(conn));
                    (!targets.is_empty()).then_some((users, targets))
                })
            };
            if let Some((users, targets)) = payload {
                self.send_presence(&room, users, targets);
            }
        }
        if uncached.is_empty() {
            return;
        }
        let fetched = match self.store.presence_list_many(&uncached).await {
            Ok(v) => v,
            Err(e) => {
                warn!(error = %e, rooms = uncached.len(), "presence: cannot read watched rooms");
                return;
            }
        };
        for (room, raw) in uncached.into_iter().zip(fetched) {
            let users = aggregate(
                raw.values()
                    .filter_map(|v| serde_json::from_str::<Entry>(v).ok()),
            );
            let _guard = self.refresh_locks.lock(&room).await;
            let (to_send, targets): (Vec<PresenceUser>, PresenceTargets) = {
                let mut rooms = self.rooms();
                let Some(r) = rooms.get_mut(&room) else {
                    continue;
                };
                if let Some(existing) = &r.last_sent {
                    // A serialized `refresh` populated `last_sent` while our pipeline was in
                    // flight: never overwrite newer state, just send the cached list to `conn`.
                    let targets = r.delivery_targets(false, Some(conn));
                    (existing.clone(), targets)
                } else {
                    r.last_sent = Some(users.clone());
                    let targets = r.delivery_targets(true, Some(conn));
                    (users, targets)
                }
            };
            if !targets.is_empty() {
                self.send_presence(&room, to_send, targets);
            }
        }
    }

    pub fn unwatch(&self, room: &Room, conn: Uuid) {
        self.remove(room, |r| r.watchers.remove(&conn));
    }

    /// Removes a connection with `remove`, then the room once nobody here follows it.
    /// Whether the room is still followed locally.
    fn remove<T>(&self, room: &Room, remove: impl FnOnce(&mut LocalRoom) -> T) -> bool {
        let mut rooms = self.rooms();
        let Some(r) = rooms.get_mut(room) else {
            return false;
        };
        remove(r);
        if r.is_empty() {
            rooms.remove(room);
            return false;
        }
        true
    }

    async fn announce(&self, room: &Room) {
        let msg = serde_json::to_string(&Changed {
            room: room.to_string(),
            from: self.instance.clone(),
        })
        .expect("serializes");
        if let Err(e) = self
            .store
            .publish(&self.store.presence_channel(), msg)
            .await
        {
            warn!(error = %e, "presence: cannot publish change");
        }
    }

    async fn announce_many(&self, rooms: &[Room]) {
        if rooms.is_empty() {
            return;
        }
        let msgs: Vec<String> = rooms
            .iter()
            .map(|room| {
                serde_json::to_string(&Changed {
                    room: room.to_string(),
                    from: self.instance.clone(),
                })
                .expect("serializes")
            })
            .collect();
        if let Err(e) = self
            .store
            .publish_many(&self.store.presence_channel(), &msgs)
            .await
        {
            warn!(error = %e, "presence: cannot publish batched changes");
        }
    }

    /// Re-reads the room and pushes the list to local members if it changed
    /// (and to `force` in any case).
    pub async fn refresh(&self, room: &Room, force: Option<Uuid>) {
        if !self.has_room(room) {
            return;
        }
        let _guard = self.refresh_locks.lock(room).await;

        let raw = match self.store.presence_list(room).await {
            Ok(raw) => raw,
            Err(e) => return warn!(error = %e, %room, "presence: cannot read room"),
        };
        let users = aggregate(
            raw.values()
                .filter_map(|v| serde_json::from_str::<Entry>(v).ok()),
        );

        let targets: Vec<(Uuid, mpsc::Sender<Message>, bool)> = {
            let mut rooms = self.rooms();
            let Some(r) = rooms.get_mut(room) else { return };
            let changed = r.last_sent.as_ref() != Some(&users);
            if changed {
                r.last_sent = Some(users.clone());
            }
            r.delivery_targets(changed, force)
        };
        if !targets.is_empty() {
            self.send_presence(room, users, targets);
        }
    }

    fn send_presence(
        &self,
        room: &Room,
        users: Vec<PresenceUser>,
        targets: Vec<(Uuid, mpsc::Sender<Message>, bool)>,
    ) {
        let text = protocol::encode(
            &ServerMsg::Presence {
                room: room.to_string(),
                users,
            },
            None,
        );
        // Pre-anonymize at most once per visibility class (plain vs anon_view) so each
        // recipient's writer task hits the zero-parse fast path and shares `Utf8Bytes`.
        let has_anon = text.contains("\"anon\"");
        let (raw_text, mut plain_frame): (Option<String>, Option<Message>) = if has_anon {
            (Some(text), None)
        } else {
            (None, Some(Message::Text(text.into())))
        };
        let mut anon_frame: Option<Message> = None;
        for (id, tx, is_anon) in targets {
            let frame = if !has_anon {
                plain_frame.as_ref().expect("plain frame").clone()
            } else if is_anon {
                let src = raw_text.as_deref().expect("raw text");
                anon_frame
                    .get_or_insert_with(|| {
                        Message::Text(crate::avatar::anonymize(src, true).into_owned().into())
                    })
                    .clone()
            } else {
                let src = raw_text.as_deref().expect("raw text");
                plain_frame
                    .get_or_insert_with(|| {
                        Message::Text(crate::avatar::anonymize(src, false).into_owned().into())
                    })
                    .clone()
            };
            match tx.try_send(frame) {
                Ok(()) => metrics::counter!("rt_messages_out_total").increment(1),
                Err(mpsc::error::TrySendError::Full(_)) => {
                    self.registry.close_conn(id, ByeReason::Slow);
                }
                Err(mpsc::error::TrySendError::Closed(_)) => {}
            }
        }
    }

    /// Rooms with local members (whose Valkey hash fields need `HEXPIRE`).
    fn member_rooms(&self) -> Vec<(Room, Vec<String>)> {
        self.rooms()
            .iter()
            .filter(|(_, r)| !r.members.is_empty())
            .map(|(room, r)| {
                (
                    room.clone(),
                    r.members.keys().map(Uuid::to_string).collect(),
                )
            })
            .collect()
    }

    /// Rooms that need periodic expiry checks: rooms with local members, rooms whose initial
    /// read failed (`last_sent` is `None`), or watched rooms with at least one known user.
    /// Empty watcher-only list rooms are skipped (remote joins arrive via pub/sub `rt:pc`).
    fn refreshable_rooms(&self) -> Vec<Room> {
        self.rooms()
            .iter()
            .filter(|(_, r)| {
                !r.members.is_empty() || r.last_sent.as_ref().is_none_or(|u| !u.is_empty())
            })
            .map(|(room, _)| room.clone())
            .collect()
    }

    /// Every room currently followed here (members or watchers), used on pub/sub reconnect gaps.
    fn all_rooms(&self) -> Vec<Room> {
        self.rooms().keys().cloned().collect()
    }

    fn has_room(&self, room: &Room) -> bool {
        self.rooms().contains_key(room)
    }

    /// Re-inserts local presence entries that Valkey reported missing (`HEXPIRE = -2`, e.g.
    /// after a Valkey restart or network partition exceeding `presence_ttl_secs`).
    /// Processes in 200-entry chunks so every chunk written to Valkey is always re-verified
    /// against concurrent `leave`/`update` even if a later chunk fails. Returns `false` if
    /// shutdown was requested via `stop`.
    async fn restore_missing(
        &self,
        missing: Vec<(Room, Vec<String>)>,
        stop: &mut watch::Receiver<bool>,
    ) -> bool {
        if *stop.borrow() {
            return false;
        }
        let mut snapshots: Vec<(Room, Uuid, String, String)> = Vec::new();
        {
            let rooms = self.rooms();
            for (room, conns) in missing {
                let Some(r) = rooms.get(&room) else {
                    continue;
                };
                for conn_str in conns {
                    let Ok(id) = Uuid::parse_str(&conn_str) else {
                        continue;
                    };
                    if let Some(m) = r.members.get(&id) {
                        snapshots.push((room.clone(), id, conn_str, m.entry_json.clone()));
                    }
                }
            }
        }
        if snapshots.is_empty() {
            return true;
        }

        let mut restored_rooms: HashSet<Room> = HashSet::new();
        for chunk in snapshots.chunks(200) {
            if *stop.borrow() {
                return false;
            }
            let writes: Vec<(Room, String, String)> = chunk
                .iter()
                .map(|(r, _, c, j)| (r.clone(), c.clone(), j.clone()))
                .collect();
            let write_ok = tokio::select! {
                _ = stop.changed() => return false,
                res = self.store.presence_set_many(&writes, self.ttl_secs) => match res {
                    Ok(()) => true,
                    Err(e) => {
                        warn!(error = %e, entries = writes.len(), "presence: cannot restore missing entries");
                        false
                    }
                }
            };
            if !write_ok {
                break;
            }

            // Re-verify this chunk immediately so concurrent `leave`/`update` are never lost
            // even if a subsequent chunk encounters a Valkey error.
            let mut deletes: Vec<(Room, String)> = Vec::new();
            let mut rewrites: Vec<(Room, String, String)> = Vec::new();
            {
                let rooms = self.rooms();
                for (room, id, conn_str, json) in chunk {
                    match rooms.get(room).and_then(|r| r.members.get(id)) {
                        None => deletes.push((room.clone(), conn_str.clone())),
                        Some(m) if &m.entry_json != json => {
                            rewrites.push((room.clone(), conn_str.clone(), m.entry_json.clone()));
                            restored_rooms.insert(room.clone());
                        }
                        Some(_) => {
                            restored_rooms.insert(room.clone());
                        }
                    }
                }
            }
            if !rewrites.is_empty() {
                tokio::select! {
                    _ = stop.changed() => return false,
                    res = self.store.presence_set_many(&rewrites, self.ttl_secs) => {
                        if let Err(e) = res {
                            warn!(error = %e, "presence: cannot rewrite raced restored entries");
                        }
                    }
                }
            }
            if !deletes.is_empty() {
                tokio::select! {
                    _ = stop.changed() => return false,
                    _ = futures_util::stream::iter(deletes)
                        .for_each_concurrent(16, |(room, conn_str)| async move {
                            let _ = self.store.presence_del(&room, &conn_str).await;
                        }) => {}
                }
            }
        }
        let to_refresh: Vec<Room> = restored_rooms.into_iter().collect();
        if to_refresh.is_empty() {
            return !*stop.borrow();
        }
        if *stop.borrow() {
            return false;
        }
        tokio::select! {
            _ = stop.changed() => return false,
            _ = self.announce_many(&to_refresh) => {}
        }
        if *stop.borrow() {
            return false;
        }
        tokio::select! {
            _ = stop.changed() => return false,
            _ = futures_util::stream::iter(to_refresh)
                .for_each_concurrent(16, |room| async move {
                    self.refresh(&room, None).await;
                }) => {}
        }
        !*stop.borrow()
    }

    /// Keeps this instance's fields alive and notices entries that expired elsewhere.
    /// TTL renewal (`HEXPIRE`) and remote-expiry refreshes run on independent, staggered loops
    /// so a burst of watched rooms can never starve `HEXPIRE` of live members or race `touch`.
    pub async fn heartbeat(self: Arc<Self>, every: Duration, stop: watch::Receiver<bool>) {
        let touch = {
            let this = Arc::clone(&self);
            let mut stop = stop.clone();
            async move {
                let mut tick = tokio::time::interval(every);
                tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    if *stop.borrow() {
                        return;
                    }
                    tokio::select! {
                        _ = tick.tick() => {}
                        _ = stop.changed() => return,
                    }
                    let rooms = this.member_rooms();
                    if rooms.is_empty() {
                        continue;
                    }
                    match this.store.presence_touch(&rooms, this.ttl_secs).await {
                        Ok(missing) if !missing.is_empty() => {
                            if !this.restore_missing(missing, &mut stop).await {
                                return;
                            }
                        }
                        Ok(_) => {}
                        Err(e) => warn!(error = %e, "presence: heartbeat failed"),
                    }
                }
            }
        };
        let sweep = {
            let this = Arc::clone(&self);
            let mut stop = stop;
            async move {
                // Stagger half a period behind `touch` so Valkey wipes are restored before `sweep`
                // reads the hash and peak Valkey traffic is spread across the interval.
                let mut tick =
                    tokio::time::interval_at(tokio::time::Instant::now() + every / 2, every);
                tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    if *stop.borrow() {
                        return;
                    }
                    tokio::select! {
                        _ = tick.tick() => {}
                        _ = stop.changed() => return,
                    }
                    let rooms = this.refreshable_rooms();
                    if rooms.is_empty() {
                        continue;
                    }
                    tokio::select! {
                        _ = stop.changed() => return,
                        _ = futures_util::stream::iter(rooms)
                            .for_each_concurrent(16, |room| {
                                let this = Arc::clone(&this);
                                async move { this.refresh(&room, None).await }
                            }) => {}
                    }
                }
            }
        };
        tokio::join!(touch, sweep);
    }

    /// Reacts to changes announced by other instances.
    /// Decouples pub/sub message ingestion from Valkey refreshes via a coalescing dirty room
    /// set so `sub.rx` is always drained without falling into lag livelocks.
    pub async fn listen(self: Arc<Self>, cfg: Arc<Config>, stop: watch::Receiver<bool>) {
        let dirty: Arc<Mutex<HashSet<Room>>> = Arc::default();
        let gap = Arc::new(AtomicBool::new(false));
        let done = Arc::new(AtomicBool::new(false));
        let notify = Arc::new(Notify::new());

        let reader = {
            let this = Arc::clone(&self);
            let cfg = Arc::clone(&cfg);
            let mut stop = stop.clone();
            let dirty = Arc::clone(&dirty);
            let gap = Arc::clone(&gap);
            let done = Arc::clone(&done);
            let notify = Arc::clone(&notify);
            async move {
                let channel = this.store.presence_channel();
                let mut retry_delay = Duration::from_millis(250);
                let mut reopened = false;
                loop {
                    let mut sub =
                        match Listener::open(&cfg.valkey, "presence", channel.clone(), &mut stop)
                            .await
                        {
                            ListenerOpen::Connected(sub) => sub,
                            ListenerOpen::Stopped | ListenerOpen::NoPerm => break,
                        };
                    let connected_at = std::time::Instant::now();
                    if reopened {
                        metrics::counter!("rt_pubsub_reconnects_total", "listener" => "presence")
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
                        if this.has_room(&room) {
                            debug!(%room, "presence: remote change");
                            dirty.lock().expect("presence dirty poisoned").insert(room);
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
                        "presence listener closed, reconnecting"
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
                        let mut d = dirty.lock().expect("presence dirty poisoned");
                        for room in this.all_rooms() {
                            d.insert(room);
                        }
                    }
                    let batch: Vec<Room> = {
                        let mut d = dirty.lock().expect("presence dirty poisoned");
                        d.drain().collect()
                    };
                    if !batch.is_empty() {
                        tokio::select! {
                            _ = stop.changed() => return,
                            _ = futures_util::stream::iter(batch)
                                .for_each_concurrent(16, |room| {
                                    let this = Arc::clone(&this);
                                    async move { this.refresh(&room, None).await }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn e(uid: u64, name: &str, since: u64) -> Entry {
        Entry {
            uid,
            name: name.into(),
            since,
            active: false,
            avatar: None,
            composing: None,
            anon: None,
            draft_kinds: None,
        }
    }

    #[test]
    fn user_is_active_if_any_tab_is() {
        let mut tab2 = e(1, "alice", 20);
        tab2.active = true;
        let users = aggregate([e(1, "alice", 10), tab2, e(2, "bob", 5)]);
        assert_eq!(
            users.iter().map(|u| (u.id, u.active)).collect::<Vec<_>>(),
            [(2, false), (1, true)]
        );
    }

    #[test]
    fn entries_without_activity_are_active() {
        let old: Entry = serde_json::from_str(r#"{"uid":1,"name":"a","since":1}"#).unwrap();
        assert!(old.active);
    }

    #[test]
    fn one_entry_per_user_ordered_by_arrival() {
        let users = aggregate([
            e(2, "bob", 20),
            e(1, "alice", 30),
            e(2, "bob", 10),
            e(3, "carol", 10),
        ]);
        assert_eq!(
            users,
            vec![
                PresenceUser {
                    id: 2,
                    name: "bob".into(),
                    since: 10,
                    active: false,
                    avatar: None,
                    composing: None,
                    anon: None,
                },
                PresenceUser {
                    id: 3,
                    name: "carol".into(),
                    since: 10,
                    active: false,
                    avatar: None,
                    composing: None,
                    anon: None,
                },
                PresenceUser {
                    id: 1,
                    name: "alice".into(),
                    since: 30,
                    active: false,
                    avatar: None,
                    composing: None,
                    anon: None,
                },
            ]
        );
        assert!(aggregate([]).is_empty());
    }

    #[test]
    fn aggregate_is_deterministic_and_preserves_anonymization() {
        let mut a1 = e(1, "Alice", 10);
        a1.composing = Some("task".into());
        a1.anon = None;
        let mut a2 = e(1, "Alice", 20);
        a2.composing = Some("followup".into());
        a2.anon = Some(Anon {
            name: "Support".into(),
            avatar: None,
        });
        let forward = aggregate([a1.clone(), a2.clone()]);
        let reverse = aggregate([a2, a1]);
        assert_eq!(forward, reverse, "order-independent aggregation");
        assert_eq!(forward[0].composing.as_deref(), Some("followup"));
        assert_eq!(
            forward[0].anon.as_ref().map(|a| a.name.as_str()),
            Some("Support"),
            "anonymization preserved when any connection requires it"
        );
    }

    #[tokio::test]
    async fn refresh_serializes_across_empty_and_rejoin() {
        let registry = Registry::new(10, 100);
        let presence = Presence::new(Store::disconnected(), registry, 30);
        let room = Room::parse("Ticket:99", &["Ticket".into()]).unwrap();
        let (tx1, _rx1) = mpsc::channel(4);
        let (tx2, _rx2) = mpsc::channel(4);
        let c1 = Uuid::new_v4();
        let c2 = Uuid::new_v4();

        // Member 1 joins and an in-flight refresh acquires the room's refresh lock.
        presence
            .rooms()
            .entry(room.clone())
            .or_default()
            .members
            .insert(
                c1,
                LocalMember {
                    tx: tx1,
                    anon_view: Arc::new(AtomicBool::new(false)),
                    entry_json: "{}".into(),
                    stale: false,
                },
            );
        let inflight_guard = presence.refresh_locks.lock(&room).await;

        // Room empties, then member 2 re-joins while the first refresh is still in flight.
        presence.remove(&room, |r| r.members.remove(&c1));
        presence
            .rooms()
            .entry(room.clone())
            .or_default()
            .members
            .insert(
                c2,
                LocalMember {
                    tx: tx2,
                    anon_view: Arc::new(AtomicBool::new(false)),
                    entry_json: "{}".into(),
                    stale: false,
                },
            );

        // A new refresh MUST block behind the in-flight refresh rather than racing it.
        let waited =
            tokio::time::timeout(Duration::from_millis(50), presence.refresh(&room, Some(c2)))
                .await;
        assert!(
            waited.is_err(),
            "second refresh ran concurrently with in-flight refresh across empty -> re-join"
        );
        drop(inflight_guard);
        presence.refresh(&room, Some(c2)).await;
        assert!(
            presence.refresh_locks.is_empty(),
            "presence refresh_locks must be empty once refreshes complete"
        );
    }

    #[test]
    fn targets_deduplicate_member_watchers_and_suppress_stale_member() {
        let mut r = LocalRoom::default();
        let (tx1, _rx1) = mpsc::channel(4);
        let (tx2, _rx2) = mpsc::channel(4);
        let c1 = Uuid::new_v4();
        let c2 = Uuid::new_v4();
        r.members.insert(
            c1,
            LocalMember {
                tx: tx1.clone(),
                anon_view: Arc::new(AtomicBool::new(false)),
                entry_json: "{}".into(),
                stale: true,
            },
        );
        r.watchers.insert(
            c1,
            LocalWatcher {
                tx: tx1,
                anon_view: Arc::new(AtomicBool::new(false)),
            },
        );
        r.members.insert(
            c2,
            LocalMember {
                tx: tx2.clone(),
                anon_view: Arc::new(AtomicBool::new(false)),
                entry_json: "{}".into(),
                stale: false,
            },
        );
        r.watchers.insert(
            c2,
            LocalWatcher {
                tx: tx2,
                anon_view: Arc::new(AtomicBool::new(false)),
            },
        );
        let ids: Vec<Uuid> = r
            .delivery_targets(true, None)
            .into_iter()
            .map(|(id, _, _)| id)
            .collect();
        assert_eq!(
            ids,
            vec![c2],
            "stale member c1 must not leak via watchers and live member c2 must not get duplicates"
        );
    }

    #[test]
    fn aggregate_caps_large_rooms_prioritizing_composing_and_active() {
        let mut entries = Vec::new();
        // 300 inactive early viewers (uid 1..=300)
        for uid in 1..=300u64 {
            entries.push(e(uid, &format!("idle-{uid}"), uid));
        }
        // 1 late active viewer (uid 900) and 1 late composing viewer (uid 901)
        let mut active_user = e(900, "active", 900);
        active_user.active = true;
        entries.push(active_user);
        let mut composing_user = e(901, "composing", 901);
        composing_user.composing = Some("followup".into());
        entries.push(composing_user);

        let users = aggregate(entries);
        assert!(
            users.len() <= 250,
            "presence list must be capped for large rooms, got {}",
            users.len()
        );
        assert!(
            users.iter().any(|u| u.id == 900),
            "active user must be prioritized over idle viewers"
        );
        assert!(
            users.iter().any(|u| u.id == 901),
            "composing user must be prioritized over idle viewers"
        );
        assert!(
            users
                .windows(2)
                .all(|w| (w[0].since, w[0].id) <= (w[1].since, w[1].id)),
            "capped output must remain stably ordered by (since, id)"
        );
    }

    #[tokio::test]
    async fn watch_many_serializes_behind_refresh_locks() {
        let registry = Registry::new(10, 100);
        let presence = Presence::new(Store::disconnected(), registry, 30);
        let room = Room::parse("Ticket:105", &["Ticket".into()]).unwrap();
        let watcher = Uuid::new_v4();
        let (tx, mut rx) = mpsc::channel(4);

        // Pre-populate cached `last_sent` and hold the room's refresh lock (simulating an
        // in-flight `refresh()`).
        presence.rooms().entry(room.clone()).or_default().last_sent = Some(vec![]);
        let inflight_guard = presence.refresh_locks.lock(&room).await;

        let watch_fut = presence.watch_many(
            std::slice::from_ref(&room),
            watcher,
            tx,
            Arc::new(AtomicBool::new(false)),
        );
        let mut pinned = Box::pin(watch_fut);
        assert!(
            tokio::time::timeout(Duration::from_millis(40), &mut pinned)
                .await
                .is_err(),
            "watch_many must wait for in-flight refresh_locks before delivering cached presence"
        );
        // Simulate in-flight refresh updating `last_sent` before releasing the lock.
        presence.rooms().get_mut(&room).unwrap().last_sent = Some(vec![PresenceUser {
            id: 42,
            name: "Fresh".into(),
            since: 10,
            active: true,
            avatar: None,
            composing: None,
            anon: None,
        }]);
        drop(inflight_guard);
        pinned.await;

        let frame = rx.try_recv().expect("watcher must receive fresh presence");
        let Message::Text(text) = frame else {
            panic!("expected text frame");
        };
        assert!(
            text.contains("\"Fresh\""),
            "watcher must receive the post-refresh presence, not stale snapshot: {text}"
        );
        assert!(presence.refresh_locks.is_empty());
    }

    #[tokio::test]
    async fn restore_missing_returns_false_when_stop_is_already_set() {
        let registry = Registry::new(10, 100);
        let presence = Presence::new(Store::disconnected(), registry, 30);
        let room = Room::parse("Ticket:106", &["Ticket".into()]).unwrap();
        let (stop_tx, mut stop_rx) = watch::channel(true);
        assert!(
            !presence
                .restore_missing(vec![(room, vec![Uuid::new_v4().to_string()])], &mut stop_rx)
                .await,
            "restore_missing must exit immediately returning false when stop is true"
        );
        drop(stop_tx);
    }
}
