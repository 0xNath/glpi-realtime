//! Who is looking at which item, across every server instance.
//!
//! - Valkey hash `rt:p:{room}`: one field per connection (`conn id` → JSON entry) with a
//!   field TTL. Live instances refresh their fields every `heartbeat`; the fields of a
//!   crashed instance expire on their own.
//! - Channel `rt:pc`: "room X changed". Every instance with local members in X re-reads the
//!   hash and pushes the new list to them.
//! - Clients always receive the full list of users (one entry per user, whatever the number
//!   of tabs), only when it changes. A joining connection always gets it.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::ws::Message;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, watch};
use tracing::{debug, warn};
use uuid::Uuid;

use crate::avatar::{Anon, Avatar};
use crate::config::Config;
use crate::protocol::{self, ByeReason, Room, ServerMsg};
use crate::registry::Registry;
use crate::store::{Listener, Received, Store};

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
    /// Serializes refreshes of this room so that an older list never overwrites a newer one.
    refresh_lock: Arc<tokio::sync::Mutex<()>>,
}

impl LocalRoom {
    fn is_empty(&self) -> bool {
        self.members.is_empty() && self.watchers.is_empty()
    }
}

pub struct Presence {
    store: Store,
    registry: Arc<Registry>,
    instance: String,
    ttl_secs: i64,
    rooms: Mutex<HashMap<Room, LocalRoom>>,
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
                },
            );
        self.record_json(room, conn, &json).await;
        self.announce(room).await;
        self.refresh(room, Some(conn)).await;
    }

    /// Replaces the entry of a connection already in the room (activity / composing / grant change).
    pub async fn update(&self, room: &Room, conn: Uuid, entry: Entry) {
        let json = serde_json::to_string(&entry).expect("entry serializes");
        let present = {
            let mut rooms = self.rooms();
            if let Some(m) = rooms.get_mut(room).and_then(|r| r.members.get_mut(&conn)) {
                m.entry_json.clone_from(&json);
                true
            } else {
                false
            }
        };
        if !present || !self.record_json(room, conn, &json).await {
            return;
        }
        self.announce(room).await;
        self.refresh(room, None).await;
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

    pub async fn leave(&self, room: &Room, conn: Uuid) {
        let still_local = self.remove(room, |r| r.members.remove(&conn));
        if let Err(e) = self.store.presence_del(room, &conn.to_string()).await {
            warn!(error = %e, %room, "presence: cannot record leave");
        }
        self.announce(room).await;
        if still_local {
            self.refresh(room, None).await;
        }
    }

    /// Follows a room's list without being in it (list pages). The current list is sent.
    pub async fn watch(
        &self,
        room: &Room,
        conn: Uuid,
        tx: mpsc::Sender<Message>,
        anon_view: Arc<AtomicBool>,
    ) {
        self.rooms()
            .entry(room.clone())
            .or_default()
            .watchers
            .insert(conn, LocalWatcher { tx, anon_view });
        self.refresh(room, Some(conn)).await;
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

    /// Re-reads the room and pushes the list to local members if it changed
    /// (and to `force` in any case).
    pub async fn refresh(&self, room: &Room, force: Option<Uuid>) {
        let lock = {
            match self.rooms().get(room) {
                Some(r) => Arc::clone(&r.refresh_lock),
                None => return,
            }
        };
        let _guard = lock.lock().await;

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
            r.members
                .iter()
                .map(|(id, m)| (*id, &m.tx, m.anon_view.load(Ordering::Acquire)))
                .chain(
                    r.watchers
                        .iter()
                        .map(|(id, w)| (*id, &w.tx, w.anon_view.load(Ordering::Acquire))),
                )
                .filter(|(id, _, _)| changed || Some(*id) == force)
                .map(|(id, tx, anon)| (id, tx.clone(), anon))
                .collect()
        };
        if targets.is_empty() {
            return;
        }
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

    /// Rooms followed here, with the connections that are in them.
    fn local_rooms(&self) -> Vec<(Room, Vec<String>)> {
        self.rooms()
            .iter()
            .map(|(room, r)| {
                (
                    room.clone(),
                    r.members.keys().map(Uuid::to_string).collect(),
                )
            })
            .collect()
    }

    fn has_room(&self, room: &Room) -> bool {
        self.rooms().contains_key(room)
    }

    /// Re-inserts local presence entries that Valkey reported missing (`HEXPIRE = -2`, e.g.
    /// after a Valkey restart or network partition exceeding `presence_ttl_secs`).
    /// Re-reads and re-checks each entry around the async Valkey write so concurrent `leave`
    /// or `update` (e.g. `regrant` clearing `draft_kinds`) can never be resurrected or clobbered.
    async fn restore_missing(&self, missing: Vec<(Room, Vec<String>)>) {
        for (room, conns) in missing {
            let mut restored = false;
            for conn_str in conns {
                let Ok(id) = Uuid::parse_str(&conn_str) else {
                    continue;
                };
                let Some(json) = self
                    .rooms()
                    .get(&room)
                    .and_then(|r| r.members.get(&id))
                    .map(|m| m.entry_json.clone())
                else {
                    continue;
                };
                if !self.record_json(&room, id, &json).await {
                    continue;
                }
                // Re-verify after the await in case `leave` or `update` raced with us.
                enum PostAction {
                    Ok,
                    Delete,
                    Rewrite(String),
                }
                let action = {
                    let rooms = self.rooms();
                    match rooms.get(&room).and_then(|r| r.members.get(&id)) {
                        None => PostAction::Delete,
                        Some(m) if m.entry_json != json => {
                            PostAction::Rewrite(m.entry_json.clone())
                        }
                        Some(_) => PostAction::Ok,
                    }
                };
                match action {
                    PostAction::Ok => restored = true,
                    PostAction::Delete => {
                        let _ = self.store.presence_del(&room, &conn_str).await;
                    }
                    PostAction::Rewrite(newer) => {
                        if self.record_json(&room, id, &newer).await {
                            restored = true;
                        }
                    }
                }
            }
            if restored {
                self.announce(&room).await;
            }
        }
    }

    /// Keeps this instance's fields alive and notices entries that expired elsewhere.
    pub async fn heartbeat(self: Arc<Self>, every: Duration, mut stop: watch::Receiver<bool>) {
        let mut tick = tokio::time::interval(every);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = tick.tick() => {}
                _ = stop.changed() => return,
            }
            let rooms = self.local_rooms();
            if rooms.is_empty() {
                continue;
            }
            match self.store.presence_touch(&rooms, self.ttl_secs).await {
                Ok(missing) if !missing.is_empty() => self.restore_missing(missing).await,
                Ok(_) => {}
                Err(e) => warn!(error = %e, "presence: heartbeat failed"),
            }
            for (room, _) in &rooms {
                self.refresh(room, None).await;
            }
        }
    }

    /// Reacts to changes announced by other instances.
    pub async fn listen(self: Arc<Self>, cfg: Arc<Config>, mut stop: watch::Receiver<bool>) {
        let channel = self.store.presence_channel();
        let Some(mut sub) = Listener::open(&cfg.valkey, "presence", channel, &mut stop).await
        else {
            return;
        };
        loop {
            let text = tokio::select! {
                _ = stop.changed() => break,
                m = sub.recv() => match m {
                    Received::Message(text) => text,
                    // Changes may have been missed: every local room is read again.
                    Received::Gap => {
                        for (room, _) in self.local_rooms() {
                            self.refresh(&room, None).await;
                        }
                        continue;
                    }
                    Received::Closed => break,
                },
            };
            let Ok(c) = serde_json::from_str::<Changed>(&text) else {
                continue;
            };
            if c.from == self.instance {
                continue;
            }
            let Some(room) = Room::parse(&c.room, &cfg.security.allowed_itemtypes) else {
                continue;
            };
            if self.has_room(&room) {
                debug!(%room, "presence: remote change");
                self.refresh(&room, None).await;
            }
        }
        sub.quit().await;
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
}
