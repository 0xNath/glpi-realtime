/** Protocol v1, see docs/protocol.md. */
export const VERSION = 1;

export type ErrorCode =
  | "bad_request"
  | "unsupported_version"
  | "forbidden"
  | "rate_limited"
  | "too_many_rooms"
  | "too_many_drafts"
  | "locked"
  | "too_large"
  | "internal";

export type ByeReason = "revoked" | "shutdown" | "policy" | "slow" | "idle";

export type DraftKind = "followup" | "task" | "solution";

export type WorldEmote = "wave" | "coffee" | "alert" | "celebrate";

/** Event kinds of the 3D Tech Hub's mini-games (`world_game`). */
export type WorldGameKind = "ready" | "tag" | "seat" | "answer" | "spin" | "verdict";

export type ServerMsg =
  | { v: 1; id?: number; t: "hello"; conn: string; user: { id: number; name: string }; ping_interval: number; lock_ttl?: number }
  | { v: 1; id?: number; t: "subscribed"; room: string }
  /** `reason` is set when the server removed the subscription itself (rights lost). */
  | { v: 1; id?: number; t: "unsubscribed"; room: string; reason?: "forbidden" }
  | { v: 1; id?: number; t: "pong" }
  | { v: 1; id?: number; t: "error"; code: ErrorCode; message: string }
  | { v: 1; id?: number; t: "bye"; reason: ByeReason }
  | { v: 1; id?: number; t: "presence"; room: string; users: PresenceUser[] }
  | ({ v: 1; id?: number; t: "event"; room: string; by: Actor } & ItemEvent)
  | { v: 1; id?: number; t: "regrant"; room: string }
  | { v: 1; id?: number; t: "watching"; rooms: string[] }
  /** Item events, list changes or notifications may have been missed: re-read them. */
  | { v: 1; id?: number; t: "resync" }
  /** A followed list row changed (fields, status, actors, solution...): no content. */
  | { v: 1; id?: number; t: "changed"; room: string }
  /** Who edits the item's fields; null: nobody. */
  | { v: 1; id?: number; t: "lock"; room: string; scope: LockScope; holder: Holder | null }
  /** The user's notifications changed: refresh the bell. `alert`: ring in this tab. */
  | { v: 1; id?: number; t: "notification"; nid: string; kind: string; room: string; by: Actor; alert: boolean }
  /** Metadata of a shared draft (no HTML body). */
  | { v: 1; id?: number; t: "draft_info"; room: string; kind: string; draft_id: string; writer: Holder | null; private: boolean; updated: number | null; away: boolean; rev: number }
  /** Body of a followed or taken-over shared draft; null when ended. */
  | { v: 1; id?: number; t: "draft"; room: string; kind: string; draft_id: string; draft: DraftPayload | null }
  /** Another member asks the active writer to hand off this draft. */
  | { v: 1; id?: number; t: "draft_request"; room: string; kind: string; draft_id: string; by: { id: number; name: string; conn: string } }
  /** Acknowledgement that a pasted image was stored for a shared draft. */
  | { v: 1; id?: number; t: "draft_image_ok"; room: string; kind: string; draft_id: string; image_id: string }
  /** Reply to `draft_image_get`: image MIME and base64 data, or null when missing/expired. */
  | { v: 1; id?: number; t: "draft_image"; room: string; kind: string; draft_id: string; image_id: string; mime: string | null; data: string | null }
  /** Another technician's ephemeral position/emote in the 3D Tech Hub (`World:0`). */
  | { v: 1; id?: number; t: "world_peer"; conn: string; user: { id: number; name: string; avatar?: Avatar }; x: number; y: number; z: number; yaw: number; emote?: WorldEmote }
  /** Another technician's mini-game event in `World:0` (match `m`, kind `k`, numbers `a`). */
  | { v: 1; id?: number; t: "world_game_peer"; conn: string; user: { id: number; name: string; avatar?: Avatar }; m: string; k: WorldGameKind; a: number[] };

export interface DraftPayload {
  writer: Holder;
  html: string;
  private: boolean;
  meta?: Record<string, string>;
  updated: number;
  rev: number;
}

export type ServerMsgOf<K extends ServerMsg["t"]> = Extract<ServerMsg, { t: K }>;

/** `fields`: the item's fields panel; `solution`: writing a solution. */
export type LockScope = "fields" | "solution";

export interface Holder {
  /** Connection id: ours when it equals the `conn` of our `hello`. */
  conn: string;
  id: number;
  name: string;
  /** Unix seconds. */
  since: number;
  avatar?: Avatar;
  /** Fields held for an answer that changes the status, not to edit them. */
  reason?: "solution" | "pending";
}

/** Who did it; id 0 for GLPI itself (crons, mail collector). */
export interface Actor {
  id: number;
  name: string;
}

/** Something changed on an item. No content: reload from GLPI to see it. */
export interface ItemEvent {
  /** `item.update`, `followup.add`, `task.delete`, `actor.add`, ... */
  kind: string;
  item?: { type: string; id: number };
  /** Changed fields, for `item.update`. */
  fields?: string[];
}

export interface PresenceUser {
  id: number;
  name: string;
  /** Unix seconds. */
  since: number;
  /** Active on at least one of their tabs. */
  active: boolean;
  /** As GLPI draws it; absent for old sessions. */
  avatar?: Avatar;
  /** Answer they are writing in the timeline: followup, task, solution... */
  composing?: string;
}

export interface Avatar {
  /** Same-origin path of the picture, empty when GLPI draws initials. */
  picture: string;
  initials: string;
  color: string;
  fg: string;
}

export type ClientMsg =
  | { t: "sub"; room: string }
  | { t: "unsub"; room: string }
  | { t: "ping" }
  | { t: "activity"; active: boolean }
  | { t: "lock"; room: string; force?: boolean; scope?: LockScope; reason?: "solution" | "pending" }
  | { t: "unlock"; room: string; scope?: LockScope }
  | { t: "compose"; room: string; kind: string | null }
  | { t: "watch"; rooms: string[] }
  | { t: "draft"; room: string; kind: string; draft_id: string; html: string; private: boolean; meta?: Record<string, string> }
  | { t: "draft_patch"; room: string; kind: string; draft_id: string; base_rev: number; prefix: number; suffix: number; insert: string; private: boolean; meta?: Record<string, string> }
  | { t: "draft_end"; room: string; kind: string; draft_id: string }
  | { t: "draft_watch"; room: string; kind: string; draft_id: string; on: boolean }
  | { t: "draft_take"; room: string; kind: string; draft_id: string }
  | { t: "draft_request"; room: string; kind: string; draft_id: string }
  | { t: "draft_handoff"; room: string; kind: string; draft_id: string; to_conn?: string }
  | { t: "draft_image_put"; room: string; kind: string; draft_id: string; image_id: string; mime: string; data: string }
  | { t: "draft_image_get"; room: string; kind: string; draft_id: string; image_id: string }
  | { t: "world_move"; x: number; y: number; z: number; yaw: number; emote?: WorldEmote }
  /** `m`: 1 to 16 lowercase hex; `a`: at most 4 integers in [-1e6, 1e6]; max 10 Hz. */
  | { t: "world_game"; m: string; k: WorldGameKind; a: number[] };

/** Close code meaning "session revoked": do not reconnect before a new GLPI page load. */
export const CLOSE_REVOKED = 4001;

export function parse(data: unknown): ServerMsg | null {
  if (typeof data !== "string") return null;
  try {
    const m = JSON.parse(data);
    return m && m.v === VERSION && typeof m.t === "string" ? (m as ServerMsg) : null;
  } catch {
    return null;
  }
}
