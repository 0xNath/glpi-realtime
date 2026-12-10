import type { Avatar, WorldEmote } from "../protocol.ts";

export type WingId = "hub" | "datacenter" | "warroom" | "projects" | "break" | "tribunal";

export interface WorldUser {
  id: number;
  name: string;
  initials: string;
  color: string;
}

export interface WorldStats {
  open_tickets: number;
  urgent_tickets: number;
  unassigned_tickets: number;
  computers: number;
  network: number;
  printers: number;
  changes: number;
  problems: number;
  projects: number;
}

export interface WorldTicket {
  id: number;
  name: string;
  status: number;
  status_label: string;
  priority: number;
  priority_label: string;
  urgency: number;
  unassigned: boolean;
  date_mod: string;
  url: string;
}

export interface WorldAsset {
  itemtype: string;
  id: number;
  name: string;
  serial: string;
  comment: string;
  url: string;
}

export interface WorldChange {
  id: number;
  name: string;
  status: number;
  status_label?: string;
  priority: number;
  priority_label?: string;
  url: string;
}

export interface WorldProblem {
  id: number;
  name: string;
  status: number;
  status_label?: string;
  priority: number;
  priority_label?: string;
  url: string;
}

export interface WorldProject {
  id: number;
  name: string;
  percent_done: number;
  url: string;
}

export interface WorldPayload {
  user: WorldUser;
  ws_path: string;
  root_doc: string;
  stats: WorldStats;
  tickets: WorldTicket[];
  assets: WorldAsset[];
  changes: WorldChange[];
  problems: WorldProblem[];
  projects: WorldProject[];
}

export interface Box2 {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface Box3 extends Box2 {
  minY: number;
  maxY: number;
}

export type InteractableKind = "ticket" | "asset" | "change" | "problem" | "project" | "easteregg";

export interface Interactable {
  id: string;
  wing: WingId;
  kind: InteractableKind;
  badge: string;
  title: string;
  subtitle: string;
  meta: string;
  accent: string;
  /** Safe same-origin GLPI form URL (absent for local easter-egg props). */
  url?: string;
  /** Flavor quote shown on E-interact when `url` is absent. */
  easterEggQuotes?: readonly string[];
  bounds: Box3;
  center: readonly [number, number, number];
}

export type PulseKind = "none" | "urgent" | "rack" | "holo" | "fire";

export interface SceneBox {
  id: string;
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
  d: number;
  rotY?: number;
  color: readonly [number, number, number];
  emissive?: readonly [number, number, number];
  /** Optional procedural texture key applied to the front (+Z local) or all faces. */
  texture?: string;
  /** When true, texture is mapped onto the +Z local face only; other faces use solid color. */
  frontOnly?: boolean;
  /** When true, texture is mapped onto the +Y top face only. */
  topOnly?: boolean;
  /** Texture repeat multiplier (for floors/walls/ceilings). */
  tileScale?: number;
  pulse?: PulseKind;
  interactableId?: string;
  alpha?: number;
}

export interface PointLight {
  x: number;
  y: number;
  z: number;
  color: readonly [number, number, number];
  intensity: number;
  radius: number;
}

export interface SpawnPoint {
  wing: WingId;
  x: number;
  y: number;
  z: number;
  yaw: number;
}

export interface TextureSpec {
  id: string;
  kind:
    | "floor_hub"
    | "floor_dc"
    | "floor_warm"
    | "wall_panel"
    | "ceiling_grid"
    | "ticket"
    | "rack"
    | "switch"
    | "printer"
    | "workstation"
    | "change"
    | "problem"
    | "project"
    | "kpi"
    | "sign"
    | "poster"
    | "holo";
  ticket?: WorldTicket;
  asset?: WorldAsset;
  change?: WorldChange;
  problem?: WorldProblem;
  project?: WorldProject;
  stats?: WorldStats;
  title?: string;
  subtitle?: string;
  accent?: string;
  variant?: number;
}

export interface WorldScene {
  boxes: SceneBox[];
  colliders: Box2[];
  interactables: Interactable[];
  textures: TextureSpec[];
  lights: PointLight[];
  spawns: Record<WingId, SpawnPoint>;
  bounds: Box2;
  rooms: readonly { wing: WingId; box: Box2; color: string; label: string }[];
}

export interface PeerRenderState {
  conn: string;
  userId: number;
  name: string;
  initials: string;
  color: string;
  fg: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  moving: boolean;
  emote?: WorldEmote;
  emoteUntil: number;
  avatar?: Avatar;
}

const SAFE_URL = /^\/(?!\/)[A-Za-z0-9/._~?=&%+,:;@#!-]{0,512}$/;
const SAFE_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

export function sanitizeSameOriginUrl(url: unknown): string {
  if (typeof url !== "string") return "";
  const trimmed = url.trim();
  return SAFE_URL.test(trimmed) ? trimmed : "";
}

function str(v: unknown, max = 160): string {
  if (typeof v !== "string") return "";
  return v.trim().slice(0, max);
}

function num(v: unknown, fallback = 0): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function nonNegInt(v: unknown): number {
  return Math.max(0, Math.floor(num(v, 0)));
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function list(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : [];
}

/** Validates and normalizes `GET /plugins/realtime/ajax/world.php` JSON defensively. */
export function parseWorldPayload(raw: unknown): WorldPayload {
  const root = rec(raw);
  const u = rec(root.user);
  const s = rec(root.stats);
  const rawColor = str(u.color, 16);
  const rawWs = str(root.ws_path, 128);

  const tickets: WorldTicket[] = list(root.tickets)
    .slice(0, 16)
    .map((t) => ({
      id: nonNegInt(t.id),
      name: str(t.name, 140) || `Ticket #${nonNegInt(t.id)}`,
      status: nonNegInt(t.status),
      status_label: str(t.status_label, 48),
      priority: Math.min(6, Math.max(1, nonNegInt(t.priority) || 3)),
      priority_label: str(t.priority_label, 48),
      urgency: Math.min(5, Math.max(1, nonNegInt(t.urgency) || 3)),
      unassigned: Boolean(t.unassigned),
      date_mod: str(t.date_mod, 40),
      url: sanitizeSameOriginUrl(t.url),
    }))
    .filter((t) => t.id > 0);

  const assets: WorldAsset[] = list(root.assets)
    .slice(0, 24)
    .map((a) => ({
      itemtype: str(a.itemtype, 48) || "Computer",
      id: nonNegInt(a.id),
      name: str(a.name, 120) || `${str(a.itemtype, 32) || "Asset"} #${nonNegInt(a.id)}`,
      serial: str(a.serial, 64),
      comment: str(a.comment, 140),
      url: sanitizeSameOriginUrl(a.url),
    }))
    .filter((a) => a.id > 0);

  const changes: WorldChange[] = list(root.changes)
    .slice(0, 8)
    .map((c) => {
      const out: WorldChange = {
        id: nonNegInt(c.id),
        name: str(c.name, 140) || `Change #${nonNegInt(c.id)}`,
        status: nonNegInt(c.status),
        priority: Math.min(6, Math.max(1, nonNegInt(c.priority) || 3)),
        url: sanitizeSameOriginUrl(c.url),
      };
      const sl = str(c.status_label, 48);
      const pl = str(c.priority_label, 48);
      if (sl) out.status_label = sl;
      if (pl) out.priority_label = pl;
      return out;
    })
    .filter((c) => c.id > 0);

  const problems: WorldProblem[] = list(root.problems)
    .slice(0, 8)
    .map((p) => {
      const out: WorldProblem = {
        id: nonNegInt(p.id),
        name: str(p.name, 140) || `Problem #${nonNegInt(p.id)}`,
        status: nonNegInt(p.status),
        priority: Math.min(6, Math.max(1, nonNegInt(p.priority) || 3)),
        url: sanitizeSameOriginUrl(p.url),
      };
      const sl = str(p.status_label, 48);
      const pl = str(p.priority_label, 48);
      if (sl) out.status_label = sl;
      if (pl) out.priority_label = pl;
      return out;
    })
    .filter((p) => p.id > 0);

  const projects: WorldProject[] = list(root.projects)
    .slice(0, 8)
    .map((p) => ({
      id: nonNegInt(p.id),
      name: str(p.name, 140) || `Project #${nonNegInt(p.id)}`,
      percent_done: Math.min(100, Math.max(0, Math.round(num(p.percent_done, 0)))),
      url: sanitizeSameOriginUrl(p.url),
    }))
    .filter((p) => p.id > 0);

  return {
    user: {
      id: nonNegInt(u.id),
      name: str(u.name, 80) || "Technician",
      initials: str(u.initials, 4).toUpperCase() || "GL",
      color: SAFE_COLOR.test(rawColor) ? rawColor : "#2563eb",
    },
    ws_path: /^\/(?!\/)[A-Za-z0-9_/.-]*$/.test(rawWs) ? rawWs : "/ws",
    root_doc: sanitizeSameOriginUrl(root.root_doc),
    stats: {
      open_tickets: nonNegInt(s.open_tickets),
      urgent_tickets: nonNegInt(s.urgent_tickets),
      unassigned_tickets: nonNegInt(s.unassigned_tickets),
      computers: nonNegInt(s.computers),
      network: nonNegInt(s.network),
      printers: nonNegInt(s.printers),
      changes: nonNegInt(s.changes),
      problems: nonNegInt(s.problems),
      projects: nonNegInt(s.projects),
    },
    tickets,
    assets,
    changes,
    problems,
    projects,
  };
}
