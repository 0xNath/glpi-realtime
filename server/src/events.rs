//! Live item events and user notifications, published by the GLPI plugin.
//!
//! The plugin publishes one JSON [`Batch`] per item and per GLPI request on the channel
//! `rt:ev`. Events carry no content: a kind (`followup.add`), the author, the sub-item
//! reference and, for item updates, the names of the changed fields. Clients reload from
//! GLPI, which applies its own rights.
//!
//! Each event says who may see it ([`Visibility`]): the server checks it against the
//! grant flags GLPI computed for each session, mirroring GLPI's `canViewItem()` rules.
//! When rights may have changed (actors, entity), the plugin deletes every grant on the
//! item and sets `regrant`: members stop receiving events until their grant is rewritten
//! by GLPI and they subscribe again.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use axum::extract::ws::Utf8Bytes;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, watch};
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::config::Config;
use crate::drafts::Kind;
use crate::protocol::{self, ByeReason, Room, ServerMsg};
use crate::registry::Registry;
use crate::store::{Grant, Listener, ListenerOpen, Received, Store};

pub const MAX_EVENTS_PER_BATCH: usize = 64;
pub const MAX_FIELDS: usize = 64;
pub const MAX_RECIPIENTS: usize = 1000;

/// Who did it (uid 0 for automatic actions: crons, mail collector).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Actor {
    #[serde(default)]
    pub id: u64,
    #[serde(default)]
    pub name: String,
    /// How the author appears to self-service users when agents are anonymized.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anon: Option<crate::avatar::Anon>,
}

impl Actor {
    /// Returns a view of this actor with `anon` stripped (and applied when `anon_view` is true).
    pub fn for_view(&self, anon_view: bool) -> Self {
        let mut out = self.clone();
        if let Some(a) = out.anon.take()
            && anon_view
        {
            out.name = a.name;
        }
        out
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ItemRef {
    #[serde(rename = "type")]
    pub itemtype: String,
    pub id: u64,
}

/// Rights family governing the visibility of a sub-item.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Right {
    Followup,
    Task,
    Validation,
    Document,
}

/// Who may receive an event, besides anyone with `read` on the item when `right` is None.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct Visibility {
    pub right: Option<Right>,
    pub private: bool,
    /// Users who always see the sub-item (author, assigned technician, approval requester/validator).
    pub uids: Vec<u64>,
    /// Groups that may see the sub-item: technician group of a private task
    /// (`see_private_task_groups`) or target approver group of an approval.
    pub groups: Vec<u64>,
}

impl Visibility {
    /// GLPI's `ITILFollowup::canViewItem()` / `CommonITILTask::canViewItem()` /
    /// `CommonITILValidation::canView()`, evaluated on the flags GLPI computed for the session.
    pub fn allows(&self, grant: &Grant, uid: u64, groups: &[u64]) -> bool {
        if self.uids.contains(&uid) {
            return true;
        }
        match self.right {
            None => true,
            Some(Right::Followup) => {
                grant.has("see_private_followup")
                    || (!self.private && grant.has("see_public_followup"))
            }
            Some(Right::Task) => {
                grant.has("see_private_task")
                    || (!self.private && grant.has("see_public_task"))
                    || (self.private
                        && grant.has("see_private_task_groups")
                        && self.groups.iter().any(|g| groups.contains(g)))
            }
            Some(Right::Validation) => {
                grant.has("see_validation") || self.groups.iter().any(|g| groups.contains(g))
            }
            Some(Right::Document) => !self.private || grant.has("see_private_document"),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Event {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item: Option<ItemRef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fields: Vec<String>,
    #[serde(default, skip_serializing)]
    pub vis: Visibility,
}

/// A personal notification: the recipients' bells must refresh (from GLPI).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Notify {
    pub to: Vec<u64>,
    /// Event (`assigned`, `commented`...), or `inbox` for a read-state change.
    pub kind: String,
    /// Item concerned (`Ticket:5`, `ProjectTask:3`); the batch room when absent.
    #[serde(default)]
    pub item: Option<String>,
    /// Read state or preferences changed: refresh silently, the author's tabs included.
    #[serde(default)]
    pub sync: bool,
}

/// What the plugin publishes, once per item and per GLPI request. Personal
/// notifications of items nobody subscribes to come without a room.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct Batch {
    #[serde(default)]
    pub room: Option<String>,
    #[serde(default)]
    pub by: Actor,
    /// Rights on the item may have changed: every grant on it was deleted.
    #[serde(default)]
    pub regrant: bool,
    /// When not empty, the regrant concerns these sessions only (token hashes): their
    /// user's rights changed, the others' grants are intact.
    #[serde(default)]
    pub sessions: Vec<String>,
    #[serde(default)]
    pub events: Vec<Event>,
    #[serde(default)]
    pub notify: Vec<Notify>,
}

fn is_word(s: &str, max: usize, extra: &[u8]) -> bool {
    !s.is_empty()
        && s.len() <= max
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || extra.contains(&b))
}

/// `Itemtype:id`, any GLPI item type (notifications are not limited to subscribable rooms).
fn is_item_ref(s: &str) -> bool {
    s.split_once(':')
        .is_some_and(|(t, id)| is_word(t, 64, b"\\") && id.parse::<u64>().is_ok_and(|n| n > 0))
}

impl Batch {
    /// Parses and validates a batch; anything malformed is dropped as a whole.
    pub fn parse(text: &str, allowed_itemtypes: &[String]) -> Option<(Option<Room>, Batch)> {
        let mut b: Batch = serde_json::from_str(text).ok()?;
        let room = match &b.room {
            Some(r) => Some(Room::parse(r, allowed_itemtypes)?),
            // Item events and regrants need a room.
            None if b.events.is_empty() && !b.regrant => None,
            None => return None,
        };
        if b.events.len() > MAX_EVENTS_PER_BATCH || b.notify.len() > MAX_EVENTS_PER_BATCH {
            return None;
        }
        b.by.name = b.by.name.chars().take(255).collect();
        b.by.anon = b.by.anon.take().and_then(crate::avatar::Anon::clean);
        if b.sessions.len() > MAX_RECIPIENTS
            || b.sessions
                .iter()
                .any(|h| h.len() != 64 || !h.bytes().all(|c| c.is_ascii_hexdigit()))
        {
            return None;
        }
        for e in &mut b.events {
            if !is_word(&e.kind, 32, b".") {
                return None;
            }
            if let Some(i) = &e.item
                && (!is_word(&i.itemtype, 64, b"\\") || i.id == 0)
            {
                return None;
            }
            e.fields.retain(|f| is_word(f, 64, b""));
            e.fields.truncate(MAX_FIELDS);
            e.vis.uids.truncate(MAX_RECIPIENTS);
            e.vis.groups.truncate(MAX_RECIPIENTS);
        }
        for n in &mut b.notify {
            if !is_word(&n.kind, 32, b".") || n.item.as_deref().is_some_and(|i| !is_item_ref(i)) {
                return None;
            }
            n.to.retain(|&u| u > 0);
            n.to.truncate(MAX_RECIPIENTS);
        }
        Some((room, b))
    }
}

/// What the hub hands to a connection task.
#[derive(Debug)]
pub enum Delivery {
    /// Item batch: the connection filters it with its own grant.
    Room(Room, Arc<Batch>),
    /// Encoded `notification` frame, already targeted (refcounted `Utf8Bytes` shared across recipients).
    Text(Utf8Bytes),
    /// Encoded room-scoped frame (e.g. `lock`): delivered only while the member is still
    /// subscribed to `Room` and not waiting on a `regrant`.
    RoomText(Room, Utf8Bytes),
    /// Encoded ephemeral room-scoped frame (e.g. `world_peer`): delivered best-effort
    /// only while subscribed and non-stale; dropped if a recipient's queue is full.
    EphemeralRoomText(Room, Utf8Bytes),
    /// Encoded draft frame (`draft`, `draft_info`, `draft_request`): the connection checks in
    /// FIFO order that it still holds a live, non-stale grant allowing `Kind`.
    DraftFrame(Room, Utf8Bytes, Kind),
    /// Encoded `changed` frame for a watched list room: gated on `self.watched.contains(&room)`.
    WatchChanged(Room, Utf8Bytes),
    /// Messages from GLPI may have been lost: tell the browser, re-read the grants.
    Resync,
    /// Rights on a watched room may have changed (`regrant`): revalidate `read` grant and evict if lost.
    WatchRegrant(Room, Arc<Vec<String>>),
}

struct UserConn {
    tx: mpsc::Sender<Delivery>,
    active: Arc<AtomicBool>,
    anon_view: Arc<AtomicBool>,
}

struct RoomConn {
    tx: mpsc::Sender<Delivery>,
    anon_view: Arc<AtomicBool>,
}

type Targets = Vec<(Uuid, mpsc::Sender<Delivery>)>;
type ViewTargets = Vec<(Uuid, mpsc::Sender<Delivery>, bool)>;

/// Local connections by room.
#[derive(Default)]
struct ByRoom(Mutex<HashMap<Room, HashMap<Uuid, RoomConn>>>);

impl ByRoom {
    fn lock(&self) -> MutexGuard<'_, HashMap<Room, HashMap<Uuid, RoomConn>>> {
        self.0.lock().expect("hub poisoned")
    }

    fn add(&self, room: &Room, conn: Uuid, tx: mpsc::Sender<Delivery>, anon_view: Arc<AtomicBool>) {
        self.lock()
            .entry(room.clone())
            .or_default()
            .insert(conn, RoomConn { tx, anon_view });
    }

    fn remove(&self, room: &Room, conn: Uuid) {
        let mut rooms = self.lock();
        if let Some(m) = rooms.get_mut(room) {
            m.remove(&conn);
            if m.is_empty() {
                rooms.remove(room);
            }
        }
    }

    /// The connections in `room`, copied: sending must not hold the lock.
    fn targets(&self, room: &Room) -> Targets {
        self.lock()
            .get(room)
            .map(|m| m.iter().map(|(id, c)| (*id, c.tx.clone())).collect())
            .unwrap_or_default()
    }

    /// The connections in `room` with their current `anon_view` flag snapshot.
    fn view_targets(&self, room: &Room) -> ViewTargets {
        self.lock()
            .get(room)
            .map(|m| {
                m.iter()
                    .map(|(id, c)| (*id, c.tx.clone(), c.anon_view.load(Ordering::Acquire)))
                    .collect()
            })
            .unwrap_or_default()
    }
}

/// Local connections by room and by user, for fan-out.
pub struct Hub {
    registry: Arc<Registry>,
    rooms: ByRoom,
    /// Current grant of each local room member (for draft handoff & DraftInfo authorization).
    grants: Mutex<HashMap<Room, HashMap<Uuid, Grant>>>,
    /// Connections of list pages following an item (`watch`): told it `changed`, no more.
    watchers: ByRoom,
    users: Mutex<HashMap<u64, HashMap<Uuid, UserConn>>>,
    /// Set to `true` only if the events pub/sub listener permanently exits due to `NOPERM`.
    events_listener_failed: AtomicBool,
}

impl Hub {
    pub fn new(registry: Arc<Registry>) -> Arc<Self> {
        Arc::new(Self {
            registry,
            rooms: ByRoom::default(),
            grants: Mutex::default(),
            watchers: ByRoom::default(),
            users: Mutex::default(),
            events_listener_failed: AtomicBool::new(false),
        })
    }

    pub fn events_listener_failed(&self) -> bool {
        self.events_listener_failed.load(Ordering::Acquire)
    }

    fn users(&self) -> MutexGuard<'_, HashMap<u64, HashMap<Uuid, UserConn>>> {
        self.users.lock().expect("hub poisoned")
    }

    pub fn add_user(
        &self,
        uid: u64,
        conn: Uuid,
        tx: mpsc::Sender<Delivery>,
        active: Arc<AtomicBool>,
        anon_view: Arc<AtomicBool>,
    ) {
        self.users().entry(uid).or_default().insert(
            conn,
            UserConn {
                tx,
                active,
                anon_view,
            },
        );
    }

    pub fn remove_user(&self, uid: u64, conn: Uuid) {
        let mut users = self.users();
        if let Some(m) = users.get_mut(&uid) {
            m.remove(&conn);
            if m.is_empty() {
                users.remove(&uid);
            }
        }
    }

    /// Registers `conn` in `room` *before* reading its grant from Valkey so any concurrent
    /// `regrant` published while `read_grant` is in flight queues on `tx` instead of being lost.
    /// Does not store a grant (draft handoffs stay blocked until [`Hub::update_grant`]).
    pub fn join_pending(
        &self,
        room: &Room,
        conn: Uuid,
        tx: mpsc::Sender<Delivery>,
        anon_view: Arc<AtomicBool>,
    ) {
        self.rooms.add(room, conn, tx, anon_view);
    }

    #[cfg(test)]
    pub fn join(&self, room: &Room, conn: Uuid, tx: mpsc::Sender<Delivery>, grant: Grant) {
        self.rooms
            .add(room, conn, tx, Arc::new(AtomicBool::new(false)));
        self.grants
            .lock()
            .expect("hub poisoned")
            .entry(room.clone())
            .or_default()
            .insert(conn, grant);
    }

    pub fn update_grant(&self, room: &Room, conn: Uuid, grant: Grant) {
        self.grants
            .lock()
            .expect("hub poisoned")
            .entry(room.clone())
            .or_default()
            .insert(conn, grant);
    }

    /// Clears a room member's cached grant while a `regrant` is pending (blocks draft handoffs).
    pub fn clear_room_grant(&self, room: &Room, conn: Uuid) {
        let mut grants = self.grants.lock().expect("hub poisoned");
        if let Some(m) = grants.get_mut(room) {
            m.remove(&conn);
            if m.is_empty() {
                grants.remove(room);
            }
        }
    }

    pub fn has_room_member(&self, room: &Room, conn: Uuid) -> bool {
        self.rooms
            .lock()
            .get(room)
            .is_some_and(|m| m.contains_key(&conn))
    }

    pub fn room_member_anon_view(&self, room: &Room, conn: Uuid) -> Option<bool> {
        self.rooms
            .lock()
            .get(room)
            .and_then(|m| m.get(&conn))
            .map(|c| c.anon_view.load(Ordering::Acquire))
    }

    pub fn leave(&self, room: &Room, conn: Uuid) {
        self.rooms.remove(room, conn);
        self.clear_room_grant(room, conn);
    }

    pub fn room_member_grant(&self, room: &Room, conn: Uuid) -> Option<Grant> {
        self.grants
            .lock()
            .expect("hub poisoned")
            .get(room)
            .and_then(|m| m.get(&conn))
            .cloned()
    }

    /// Delivers `d` to a specific local member of `room`. Returns `true` if the
    /// connection is a local member of `room`.
    pub fn send_to_room_conn(&self, room: &Room, conn: Uuid, d: Delivery) -> bool {
        let tx = self
            .rooms
            .lock()
            .get(room)
            .and_then(|m| m.get(&conn).map(|c| c.tx.clone()));
        if let Some(tx) = tx {
            self.deliver(conn, &tx, d);
            true
        } else {
            false
        }
    }

    /// A list page follows `room` (its grant has `read`).
    pub fn watch(&self, room: &Room, conn: Uuid, tx: mpsc::Sender<Delivery>) {
        self.watchers
            .add(room, conn, tx, Arc::new(AtomicBool::new(false)));
    }

    pub fn unwatch(&self, room: &Room, conn: Uuid) {
        self.watchers.remove(room, conn);
    }

    pub fn has_room(&self, room: &Room) -> bool {
        self.rooms.lock().contains_key(room)
    }

    /// Rooms with local members.
    pub fn rooms(&self) -> Vec<Room> {
        self.rooms.lock().keys().cloned().collect()
    }

    /// Encodes a room-scoped frame at most once per visibility class (`plain` vs `anon_view`)
    /// and delivers it to every local member (gated on non-stale membership).
    pub fn broadcast_pair(&self, room: &Room, encode: impl Fn(bool) -> String) {
        let targets = self.rooms.view_targets(room);
        if targets.is_empty() {
            return;
        }
        let mut plain: Option<Utf8Bytes> = None;
        let mut anon: Option<Utf8Bytes> = None;
        for (id, tx, is_anon) in targets {
            let text = if is_anon {
                anon.get_or_insert_with(|| Utf8Bytes::from(encode(true)))
                    .clone()
            } else {
                plain
                    .get_or_insert_with(|| Utf8Bytes::from(encode(false)))
                    .clone()
            };
            self.deliver(id, &tx, Delivery::RoomText(room.clone(), text));
        }
    }

    /// Encodes an ephemeral room-scoped frame (e.g. `world_peer`) at most once per
    /// visibility class (`plain` vs `anon_view`) and delivers it best-effort to every OTHER
    /// authorized local member of `room` (excluding `exclude`, skipping pending/stale members).
    /// Drops silently if a recipient's queue is full so bursty movement frames never close a
    /// peer as slow.
    pub fn broadcast_ephemeral_except(
        &self,
        room: &Room,
        exclude: Uuid,
        encode: impl Fn(bool) -> String,
    ) {
        let targets: ViewTargets = {
            let rooms = self.rooms.lock();
            let Some(members) = rooms.get(room) else {
                return;
            };
            let grants = self.grants.lock().expect("hub poisoned");
            let Some(room_grants) = grants.get(room) else {
                return;
            };
            members
                .iter()
                .filter(|(id, _)| **id != exclude && room_grants.contains_key(*id))
                .map(|(id, c)| (*id, c.tx.clone(), c.anon_view.load(Ordering::Acquire)))
                .collect()
        };
        if targets.is_empty() {
            return;
        }
        let mut plain: Option<Utf8Bytes> = None;
        let mut anon: Option<Utf8Bytes> = None;
        for (_, tx, is_anon) in targets {
            let text = if is_anon {
                anon.get_or_insert_with(|| Utf8Bytes::from(encode(true)))
                    .clone()
            } else {
                plain
                    .get_or_insert_with(|| Utf8Bytes::from(encode(false)))
                    .clone()
            };
            let _ = tx.try_send(Delivery::EphemeralRoomText(room.clone(), text));
        }
    }

    /// A `draft_info` to local members whose current grant allows `kind`, pre-encoded once
    /// per visibility class (`plain` vs `anon_view`). Connections still re-verify their grant
    /// in FIFO order on delivery.
    pub fn broadcast_info(&self, room: &Room, kind: Kind, encode: impl Fn(bool) -> String) {
        let targets: ViewTargets = {
            let rooms = self.rooms.lock();
            let Some(members) = rooms.get(room) else {
                return;
            };
            let grants = self.grants.lock().expect("hub poisoned");
            let Some(room_grants) = grants.get(room) else {
                return;
            };
            members
                .iter()
                .filter(|(id, _)| room_grants.get(*id).is_some_and(|g| kind.allows(g)))
                .map(|(id, c)| (*id, c.tx.clone(), c.anon_view.load(Ordering::Acquire)))
                .collect()
        };
        if targets.is_empty() {
            return;
        }
        let mut plain: Option<Utf8Bytes> = None;
        let mut anon: Option<Utf8Bytes> = None;
        for (id, tx, is_anon) in targets {
            let text = if is_anon {
                anon.get_or_insert_with(|| Utf8Bytes::from(encode(true)))
                    .clone()
            } else {
                plain
                    .get_or_insert_with(|| Utf8Bytes::from(encode(false)))
                    .clone()
            };
            self.deliver(id, &tx, Delivery::DraftFrame(room.clone(), text, kind));
        }
    }

    /// Closes a slow connection that could not keep up with outbound frames.
    pub fn close_slow(&self, conn: Uuid) {
        self.registry.close_conn(conn, ByeReason::Slow);
    }

    /// A connection that cannot keep up is closed rather than waited for.
    fn deliver(&self, conn: Uuid, tx: &mpsc::Sender<Delivery>, d: Delivery) {
        if let Err(mpsc::error::TrySendError::Full(_)) = tx.try_send(d) {
            self.registry.close_conn(conn, ByeReason::Slow);
        }
    }

    /// Fans a batch out to the local members of its room, then sends its notifications.
    pub fn dispatch(&self, room: Option<&Room>, batch: Batch) {
        let start = std::time::Instant::now();
        let batch = Arc::new(batch);
        if let Some(room) = room
            && (!batch.events.is_empty() || batch.regrant)
        {
            for (id, tx) in self.rooms.targets(room) {
                self.deliver(id, &tx, Delivery::Room(room.clone(), Arc::clone(&batch)));
            }
            self.tell_watchers(room, &batch);
        }
        for n in &batch.notify {
            let item = n.item.clone().or_else(|| room.map(Room::to_string));
            self.notify(item.unwrap_or_default(), &batch.by, n);
        }
        metrics::histogram!("rt_event_fanout_duration_seconds")
            .record(start.elapsed().as_secs_f64());
    }

    /// List pages: that the item changed, when anyone who may read it sees the change
    /// (not for followups, tasks or approvals, whose visibility needs more than `read`),
    /// and not on a regrant (rights on the item may be gone).
    fn tell_watchers(&self, room: &Room, batch: &Batch) {
        if batch.regrant {
            let watchers = self.watchers.targets(room);
            if watchers.is_empty() {
                return;
            }
            let sessions = Arc::new(batch.sessions.clone());
            for (id, tx) in watchers {
                self.deliver(
                    id,
                    &tx,
                    Delivery::WatchRegrant(room.clone(), Arc::clone(&sessions)),
                );
            }
            return;
        }
        if batch.events.iter().all(|e| e.vis.right.is_some()) {
            return;
        }
        let watchers = self.watchers.targets(room);
        if watchers.is_empty() {
            return;
        }
        let text = Utf8Bytes::from(protocol::encode(
            &ServerMsg::Changed {
                room: room.to_string(),
            },
            None,
        ));
        for (id, tx) in watchers {
            self.deliver(id, &tx, Delivery::WatchChanged(room.clone(), text.clone()));
        }
    }

    /// Every tab of each recipient refreshes its bell; the active ones (or all of them
    /// when none is active) are told to alert (sound). A sync never alerts and reaches
    /// the author's own tabs. Pre-encoded at most once per `(alert, anon_view)` class so
    /// 1,000-recipient fan-outs avoid per-connection JSON DOM parsing.
    fn notify(&self, item: String, by: &Actor, n: &Notify) {
        let targets: Vec<(Uuid, mpsc::Sender<Delivery>, bool, bool)> = {
            let users = self.users();
            n.to.iter()
                .filter(|uid| n.sync || **uid != by.id)
                .filter_map(|uid| users.get(uid))
                .flat_map(|conns| {
                    let any_active = conns.values().any(|c| c.active.load(Ordering::Relaxed));
                    conns.iter().map(move |(id, c)| {
                        let alert = !n.sync && (!any_active || c.active.load(Ordering::Relaxed));
                        (
                            *id,
                            c.tx.clone(),
                            alert,
                            c.anon_view.load(Ordering::Acquire),
                        )
                    })
                })
                .collect()
        };
        if targets.is_empty() {
            return;
        }
        let nid = Uuid::new_v4().to_string();
        let encode = |alert: bool, anon_view: bool| {
            protocol::encode(
                &ServerMsg::Notification {
                    nid: nid.clone(),
                    kind: n.kind.clone(),
                    room: item.clone(),
                    by: by.for_view(anon_view),
                    alert,
                },
                None,
            )
        };
        let mut loud_plain: Option<Utf8Bytes> = None;
        let mut loud_anon: Option<Utf8Bytes> = None;
        let mut quiet_plain: Option<Utf8Bytes> = None;
        let mut quiet_anon: Option<Utf8Bytes> = None;
        for (id, tx, alert, is_anon) in targets {
            metrics::counter!("rt_notifications_total", "alert" => if alert { "yes" } else { "no" }).increment(1);
            let text = match (alert, is_anon) {
                (true, false) => loud_plain
                    .get_or_insert_with(|| Utf8Bytes::from(encode(true, false)))
                    .clone(),
                (true, true) => loud_anon
                    .get_or_insert_with(|| Utf8Bytes::from(encode(true, true)))
                    .clone(),
                (false, false) => quiet_plain
                    .get_or_insert_with(|| Utf8Bytes::from(encode(false, false)))
                    .clone(),
                (false, true) => quiet_anon
                    .get_or_insert_with(|| Utf8Bytes::from(encode(false, true)))
                    .clone(),
            };
            self.deliver(id, &tx, Delivery::Text(text));
        }
    }

    /// Receives batches published by the plugin (any GLPI front end) and dispatches them.
    pub async fn listen(
        self: Arc<Self>,
        cfg: Arc<Config>,
        store: Store,
        mut stop: watch::Receiver<bool>,
    ) {
        let mut retry_delay = std::time::Duration::from_millis(250);
        let mut reopened = false;
        loop {
            let mut sub = match Listener::open(
                &cfg.valkey,
                "events",
                store.events_channel(),
                &mut stop,
            )
            .await
            {
                ListenerOpen::Connected(sub) => sub,
                ListenerOpen::Stopped => return,
                ListenerOpen::NoPerm => {
                    self.events_listener_failed.store(true, Ordering::Release);
                    return;
                }
            };
            let connected_at = std::time::Instant::now();
            info!("listening to item events");
            if reopened {
                metrics::counter!("rt_pubsub_reconnects_total", "listener" => "events")
                    .increment(1);
                if !store.wait_ready(&mut stop).await {
                    sub.quit().await;
                    return;
                }
                self.resync();
            }
            let mut closed = false;
            loop {
                let text = tokio::select! {
                    _ = stop.changed() => break,
                    m = sub.recv() => match m {
                        Received::Message(text) => text,
                        // Events nobody can replay: wait for command pool, then resync every tab.
                        Received::Gap => {
                            if !store.wait_ready(&mut stop).await {
                                break;
                            }
                            self.resync();
                            continue;
                        }
                        Received::Closed => {
                            closed = true;
                            break;
                        }
                    },
                };
                match Batch::parse(&text, &cfg.security.allowed_itemtypes) {
                    Some((room, batch)) => {
                        metrics::counter!("rt_events_total").increment(batch.events.len() as u64);
                        debug!(room = ?room.as_ref().map(Room::to_string), events = batch.events.len(), regrant = batch.regrant, "events: batch");
                        self.dispatch(room.as_ref(), batch);
                    }
                    None => {
                        metrics::counter!("rt_events_rejected_total").increment(1);
                        warn!("events: malformed batch dropped");
                    }
                }
            }
            sub.quit().await;
            if !closed || *stop.borrow() {
                return;
            }
            reopened = true;
            if connected_at.elapsed() >= std::time::Duration::from_secs(5) {
                retry_delay = std::time::Duration::from_millis(250);
            }
            warn!(
                retry_in_ms = retry_delay.as_millis() as u64,
                "events listener closed, reconnecting"
            );
            tokio::select! {
                _ = stop.changed() => return,
                _ = tokio::time::sleep(retry_delay) => {}
            }
            retry_delay = (retry_delay * 2).min(std::time::Duration::from_secs(5));
        }
    }

    /// Events, list changes or notifications may have been lost: every local connection
    /// is told to `resync` (see `ws::rooms`: it also re-reads its grants).
    pub fn resync(&self) {
        let targets: Targets = self
            .users()
            .values()
            .flat_map(|conns| conns.iter().map(|(id, c)| (*id, c.tx.clone())))
            .collect();
        for (id, tx) in targets {
            self.deliver(id, &tx, Delivery::Resync);
        }
    }
}

/// Frames of a batch that one member may see.
pub fn frames_for(
    room: &Room,
    batch: &Batch,
    grant: &Grant,
    uid: u64,
    groups: &[u64],
) -> Vec<ServerMsg> {
    batch
        .events
        .iter()
        .filter(|e| e.vis.allows(grant, uid, groups))
        .map(|e| ServerMsg::Event {
            room: room.to_string(),
            by: batch.by.clone(),
            event: e.clone(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grant(flags: &[&str]) -> Grant {
        Grant::from_flags(flags.iter().map(|f| (f.to_string(), true)))
    }

    fn types() -> Vec<String> {
        vec!["Ticket".into()]
    }

    #[test]
    fn public_followups_need_a_see_right() {
        let v = Visibility {
            right: Some(Right::Followup),
            ..Default::default()
        };
        assert!(v.allows(&grant(&["read", "see_public_followup"]), 1, &[]));
        assert!(v.allows(&grant(&["read", "see_private_followup"]), 1, &[]));
        assert!(!v.allows(&grant(&["read"]), 1, &[]));
    }

    #[test]
    fn private_followups() {
        let v = Visibility {
            right: Some(Right::Followup),
            private: true,
            uids: vec![7],
            groups: vec![],
        };
        assert!(!v.allows(&grant(&["read", "see_public_followup"]), 1, &[]));
        assert!(v.allows(&grant(&["read", "see_private_followup"]), 1, &[]));
        assert!(
            v.allows(&grant(&["read"]), 7, &[]),
            "the author sees their own"
        );
    }

    #[test]
    fn private_tasks_and_groups() {
        let v = Visibility {
            right: Some(Right::Task),
            private: true,
            uids: vec![3, 4],
            groups: vec![12],
        };
        let g = grant(&["read", "see_public_task", "see_private_task_groups"]);
        assert!(!v.allows(&g, 1, &[11]));
        assert!(v.allows(&g, 1, &[11, 12]), "member of the technician group");
        assert!(
            !v.allows(&grant(&["read", "see_public_task"]), 1, &[12]),
            "group right needed"
        );
        assert!(v.allows(&grant(&["read"]), 4, &[]), "assigned technician");
        assert!(v.allows(&grant(&["see_private_task"]), 1, &[]));
    }

    #[test]
    fn validations_need_see_validation_or_target() {
        let v = Visibility {
            right: Some(Right::Validation),
            private: false,
            uids: vec![7, 8],
            groups: vec![12],
        };
        assert!(v.allows(&grant(&["read", "see_validation"]), 1, &[]));
        assert!(
            !v.allows(&grant(&["read"]), 1, &[]),
            "missing see_validation fails closed"
        );
        assert!(
            !v.allows(&grant(&["read", "see_public_followup"]), 1, &[11]),
            "other rights or groups do not grant access"
        );
        assert!(v.allows(&grant(&["read"]), 7, &[]), "requester sees it");
        assert!(v.allows(&grant(&["read"]), 8, &[]), "validator sees it");
        assert!(
            v.allows(&grant(&["read"]), 1, &[11, 12]),
            "member of target group sees it"
        );
    }

    #[test]
    fn plain_events_reach_every_reader() {
        assert!(Visibility::default().allows(&grant(&["read"]), 1, &[]));
    }

    #[test]
    fn parse_and_validate() {
        let ok = r#"{"room":"Ticket:4","by":{"id":7,"name":"Alice"},
            "events":[{"kind":"item.update","fields":["status","bad field","priority"]},
                      {"kind":"followup.add","item":{"type":"ITILFollowup","id":3},
                       "vis":{"right":"followup","private":true,"uids":[7]}},
                      {"kind":"validation.add","item":{"type":"TicketValidation","id":5},
                       "vis":{"right":"validation","uids":[7],"groups":[9]}}],
            "notify":[{"to":[9,0],"kind":"followup"}]}"#;
        let (room, b) = Batch::parse(ok, &types()).unwrap();
        assert_eq!(room.unwrap().to_string(), "Ticket:4");
        assert_eq!(b.events[0].fields, ["status", "priority"]);
        assert_eq!(b.events[1].vis.right, Some(Right::Followup));
        assert_eq!(b.events[2].vis.right, Some(Right::Validation));
        assert_eq!(b.events[2].vis.uids, [7]);
        assert_eq!(b.events[2].vis.groups, [9]);
        assert_eq!(b.notify[0].to, [9]);

        for bad in [
            r#"{"room":"Computer:1","events":[]}"#,
            r#"{"room":"Ticket:1","events":[{"kind":"<script>"}]}"#,
            r#"{"room":"Ticket:1","events":[{"kind":"x","item":{"type":"A B","id":1}}]}"#,
            r#"{"room":"Ticket:1","events":[{"kind":"x","item":{"type":"A","id":0}}]}"#,
            r#"{"room":"Ticket:1","events":[{"kind":"x","vis":{"right":"admin"}}]}"#,
            r#"{"events":[{"kind":"item.update"}]}"#,
            r#"{"regrant":true}"#,
            r#"{"notify":[{"to":[1],"kind":"assigned","item":"Ticket"}]}"#,
            r#"{"notify":[{"to":[1],"kind":"assigned","item":"Ticket:x"}]}"#,
            "nope",
        ] {
            assert!(Batch::parse(bad, &types()).is_none(), "{bad}");
        }
    }

    #[test]
    fn personal_notifications_need_no_room() {
        let (room, b) = Batch::parse(
            r#"{"by":{"id":1,"name":"A"},"notify":[{"to":[2],"kind":"assigned","item":"ProjectTask:3"},
                {"to":[1],"kind":"inbox","sync":true}]}"#,
            &types(),
        )
        .unwrap();
        assert!(room.is_none());
        assert_eq!(b.notify[0].item.as_deref(), Some("ProjectTask:3"));
        assert!(b.notify[1].sync);
    }

    #[test]
    fn private_documents_need_see_private_document() {
        let vis = Visibility {
            right: Some(Right::Document),
            private: true,
            uids: vec![7],
            groups: vec![],
        };
        assert!(
            vis.allows(&grant(&["read"]), 7, &[]),
            "uploader always sees own private document"
        );
        assert!(
            !vis.allows(&grant(&["read", "see_private_followup"]), 1, &[]),
            "see_private_followup alone must NOT grant private document visibility"
        );
        assert!(
            vis.allows(&grant(&["read", "see_private_document"]), 1, &[]),
            "see_private_document grants private document visibility"
        );
        let pub_vis = Visibility {
            right: Some(Right::Document),
            private: false,
            uids: vec![],
            groups: vec![],
        };
        assert!(pub_vis.allows(&grant(&["read"]), 1, &[]));
    }

    #[test]
    fn visibility_is_not_sent_to_clients() {
        let (room, b) = Batch::parse(
            r#"{"room":"Ticket:4","by":{"id":7,"name":"A"},"events":[{"kind":"task.add",
                "item":{"type":"TicketTask","id":2},"vis":{"right":"task","uids":[7],"groups":[5]}}]}"#,
            &types(),
        )
        .unwrap();
        let room = room.unwrap();
        let frames = frames_for(&room, &b, &grant(&["read", "see_public_task"]), 1, &[]);
        let s = protocol::encode(&frames[0], None);
        let v: serde_json::Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v["t"], "event");
        assert_eq!(v["kind"], "task.add");
        assert_eq!(v["item"]["type"], "TicketTask");
        assert_eq!(v["by"]["name"], "A");
        assert!(v.get("vis").is_none());
    }

    #[test]
    fn join_pending_receives_regrant_without_exposing_grant() {
        let reg = Registry::new(10, 10);
        let hub = Hub::new(reg);
        let room = Room::parse("Ticket:9", &types()).unwrap();
        let conn = Uuid::new_v4();
        let (tx, mut rx) = mpsc::channel(4);

        hub.join_pending(&room, conn, tx, Arc::new(AtomicBool::new(false)));
        assert!(
            hub.room_member_grant(&room, conn).is_none(),
            "pending member must not expose a grant for handoffs before update_grant"
        );
        let (_, batch) = Batch::parse(
            r#"{"room":"Ticket:9","by":{"id":1,"name":"Admin"},"regrant":true}"#,
            &types(),
        )
        .unwrap();
        hub.dispatch(Some(&room), batch);
        match rx.try_recv().expect("regrant must queue on pending member") {
            Delivery::Room(r, b) => {
                assert_eq!(r, room);
                assert!(b.regrant);
            }
            other => panic!("unexpected delivery: {other:?}"),
        }
        hub.leave(&room, conn);
        assert!(!hub.has_room_member(&room, conn));
    }

    #[test]
    fn broadcast_info_skips_unauthorized_members() {
        let reg = Registry::new(10, 10);
        let hub = Hub::new(reg);
        let room = Room::parse("Ticket:10", &types()).unwrap();
        let tech = Uuid::new_v4();
        let self_service = Uuid::new_v4();
        let (tx_tech, mut rx_tech) = mpsc::channel(4);
        let (tx_ss, mut rx_ss) = mpsc::channel(4);

        hub.join(
            &room,
            tech,
            tx_tech,
            grant(&["read", "add_followup", "see_private_followup"]),
        );
        hub.join(&room, self_service, tx_ss, grant(&["read"]));

        let msg = ServerMsg::DraftInfo {
            room: room.to_string(),
            kind: Kind::Followup,
            draft_id: "default".into(),
            writer: None,
            private: false,
            updated: None,
            away: false,
            rev: 0,
        };
        hub.broadcast_info(&room, Kind::Followup, |_| protocol::encode(&msg, None));

        assert!(
            rx_tech.try_recv().is_ok(),
            "authorized tech member must receive DraftInfo"
        );
        assert!(
            rx_ss.try_recv().is_err(),
            "unauthorized member must not be woken by broadcast_info"
        );
    }

    #[test]
    fn broadcast_ephemeral_except_skips_sender_shares_encoding_and_drops_when_full() {
        use std::sync::atomic::AtomicUsize;

        let reg = Registry::new(10, 10);
        let r_slow = reg.register(3, "h3").unwrap();
        let slow_id = r_slow.id;
        let hub = Hub::new(reg);
        let room = Room::world();
        let sender = Uuid::new_v4();
        let peer1 = Uuid::new_v4();
        let peer2 = Uuid::new_v4();
        let anon_peer = Uuid::new_v4();
        let pending_peer = Uuid::new_v4();

        let (tx_sender, mut rx_sender) = mpsc::channel(4);
        let (tx_p1, mut rx_p1) = mpsc::channel(4);
        let (tx_p2, mut rx_p2) = mpsc::channel(4);
        let (tx_anon, mut rx_anon) = mpsc::channel(4);
        let (tx_pending, mut rx_pending) = mpsc::channel(4);
        let (tx_slow, _rx_slow) = mpsc::channel(1);
        // Fill slow peer's channel completely before broadcasting.
        tx_slow
            .try_send(Delivery::EphemeralRoomText(
                room.clone(),
                Utf8Bytes::from("prefill"),
            ))
            .unwrap();

        let read = grant(&["read"]);
        hub.join_pending(&room, sender, tx_sender, Arc::new(AtomicBool::new(false)));
        hub.update_grant(&room, sender, read.clone());
        hub.join_pending(&room, peer1, tx_p1, Arc::new(AtomicBool::new(false)));
        hub.update_grant(&room, peer1, read.clone());
        hub.join_pending(&room, peer2, tx_p2, Arc::new(AtomicBool::new(false)));
        hub.update_grant(&room, peer2, read.clone());
        hub.join_pending(&room, anon_peer, tx_anon, Arc::new(AtomicBool::new(true)));
        hub.update_grant(&room, anon_peer, read.clone());
        hub.join_pending(&room, slow_id, tx_slow, Arc::new(AtomicBool::new(false)));
        hub.update_grant(&room, slow_id, read);
        // Pending peer has not completed grant verification yet and must be skipped.
        hub.join_pending(
            &room,
            pending_peer,
            tx_pending,
            Arc::new(AtomicBool::new(false)),
        );

        let plain_encodes = AtomicUsize::new(0);
        let anon_encodes = AtomicUsize::new(0);
        hub.broadcast_ephemeral_except(&room, sender, |anon| {
            if anon {
                anon_encodes.fetch_add(1, Ordering::Relaxed);
                r#"{"t":"world_peer","v":1,"anon":true}"#.to_string()
            } else {
                plain_encodes.fetch_add(1, Ordering::Relaxed);
                r#"{"t":"world_peer","v":1,"anon":false}"#.to_string()
            }
        });

        assert_eq!(
            plain_encodes.load(Ordering::Relaxed),
            1,
            "plain payload encoded once across all non-anon recipients"
        );
        assert_eq!(
            anon_encodes.load(Ordering::Relaxed),
            1,
            "anon payload encoded once across all anon recipients"
        );
        assert!(
            rx_sender.try_recv().is_err(),
            "sender must never receive echo"
        );
        assert!(
            rx_pending.try_recv().is_err(),
            "pending ungranted member must not receive ephemeral frames"
        );
        let m1 = match rx_p1.try_recv().expect("peer1 receives frame") {
            Delivery::EphemeralRoomText(r, t) => {
                assert_eq!(r, room);
                t
            }
            other => panic!("unexpected: {other:?}"),
        };
        let m2 = match rx_p2.try_recv().expect("peer2 receives frame") {
            Delivery::EphemeralRoomText(r, t) => {
                assert_eq!(r, room);
                t
            }
            other => panic!("unexpected: {other:?}"),
        };
        assert_eq!(m1.as_str(), m2.as_str());
        assert_eq!(
            m1.as_ptr(),
            m2.as_ptr(),
            "zero-copy shared Utf8Bytes across peers"
        );
        match rx_anon.try_recv().expect("anon peer receives frame") {
            Delivery::EphemeralRoomText(_, t) => assert!(t.contains("\"anon\":true")),
            other => panic!("unexpected: {other:?}"),
        }
        assert!(
            r_slow.close.borrow().is_none(),
            "full ephemeral queue must drop without closing peer as slow"
        );
    }
}
