import type { GameId } from "./games/types.ts";
import type {
  Box2,
  Box3,
  Interactable,
  PointLight,
  SceneBox,
  SpawnPoint,
  TextureSpec,
  WingId,
  WorldAsset,
  WorldPayload,
  WorldScene,
  WorldTicket,
} from "./types.ts";

export const EYE_HEIGHT = 1.65;
export const CEILING_HEIGHT = 5.2;
export const PLAYER_RADIUS = 0.48;
export const WORLD_COORD_LIMIT = 60;

export function priorityAccent(priority: number, status = 0): { hex: string; rgb: readonly [number, number, number]; urgent: boolean } {
  if (status >= 5) {
    return { hex: "#10b981", rgb: [0.06, 0.73, 0.51], urgent: false };
  }
  if (priority >= 5) {
    return { hex: "#ef4444", rgb: [0.94, 0.27, 0.27], urgent: true };
  }
  if (priority === 4) {
    return { hex: "#f97316", rgb: [0.98, 0.45, 0.09], urgent: false };
  }
  if (priority === 3) {
    return { hex: "#f59e0b", rgb: [0.96, 0.62, 0.04], urgent: false };
  }
  return { hex: "#06b6d4", rgb: [0.02, 0.71, 0.83], urgent: false };
}

function assetStyle(itemtype: string): {
  kind: "rack" | "switch" | "printer" | "workstation";
  w: number;
  h: number;
  d: number;
  color: readonly [number, number, number];
  accentHex: string;
  accentRgb: readonly [number, number, number];
} {
  const lower = itemtype.toLowerCase();
  if (lower === "networkequipment") {
    return {
      kind: "switch",
      w: 1.32,
      h: 2.15,
      d: 0.92,
      color: [0.1, 0.14, 0.21],
      accentHex: "#06b6d4",
      accentRgb: [0.02, 0.71, 0.83],
    };
  }
  if (lower === "printer") {
    return {
      kind: "printer",
      w: 1.24,
      h: 1.26,
      d: 0.9,
      color: [0.24, 0.28, 0.35],
      accentHex: "#fbbf24",
      accentRgb: [0.98, 0.75, 0.14],
    };
  }
  if (lower === "monitor" || lower === "phone") {
    return {
      kind: "workstation",
      w: 1.18,
      h: 1.65,
      d: 0.82,
      color: [0.13, 0.17, 0.24],
      accentHex: "#60a5fa",
      accentRgb: [0.38, 0.65, 0.98],
    };
  }
  return {
    kind: "rack",
    w: 1.32,
    h: 2.55,
    d: 0.98,
    color: [0.08, 0.11, 0.16],
    accentHex: "#38bdf8",
    accentRgb: [0.22, 0.74, 0.97],
  };
}

const COFFEE_QUOTES = [
  "Fresh dark roast brewed at 200 OK. +15% ticket resolution speed.",
  "Caffeine cache hydrated in Valkey (TTL: 3600 s).",
  "Warning: running low on coffee may trigger spontaneous P1 incidents.",
  "Espresso shot pulled — still faster than waiting for DNS propagation.",
] as const;

const PRINTER_QUOTES = [
  "PRINTER-FL2: PC LOAD LETTER. Do NOT feed paper after midnight.",
  "Toner at 98%, yet refusing to print black because Cyan is low.",
  "Paper jam in Tray 4 (this printer only has 2 trays).",
  "Status: Printing 412 copies of 'test_page_final_v2.pdf'…",
] as const;

/** Game arenas: sealed boxes far from the wings, reached only by teleport. */
export const ARENAS: Record<GameId, { box: Box2; spawn: (i: number, n: number) => { x: number; z: number; yaw: number } }> = {
  potato: { box: { minX: 34, maxX: 54, minZ: -20, maxZ: 0 }, spawn: ringSpawn(44, -10, 5) },
  chairs: { box: { minX: 34, maxX: 54, minZ: 6, maxZ: 26 }, spawn: ringSpawn(44, 16, 7.5) },
  phone: { box: { minX: -54, maxX: -34, minZ: -20, maxZ: 0 }, spawn: ringSpawn(-44, -10, 5) },
  roulette: { box: { minX: -54, maxX: -34, minZ: 6, maxZ: 26 }, spawn: ringSpawn(-44, 16, 5) },
};

/** `n` evenly spaced points on a circle around (cx, cz), each facing the centre. */
function ringSpawn(cx: number, cz: number, r: number) {
  return (i: number, n: number) => {
    const a = (i / Math.max(1, n)) * Math.PI * 2;
    const x = cx + Math.cos(a) * r;
    const z = cz + Math.sin(a) * r;
    // Forward is (-sin(yaw), -cos(yaw)); aim from (x, z) to the centre.
    return { x, z, yaw: Math.atan2(cx - x, cz - z) + Math.PI };
  };
}

/**
 * `n` chair positions on a circle in the chairs arena, at least 1.6 m apart. The spacing
 * holds up to about 24 chairs (radius cap 7 m); matches are at most 8 players.
 */
export function chairPositions(n: number): { x: number; z: number }[] {
  const count = Math.max(0, Math.floor(n));
  const c = ARENAS.chairs.box;
  const cx = (c.minX + c.maxX) / 2;
  const cz = (c.minZ + c.maxZ) / 2;
  const r = Math.min(7, Math.max(1.5, (count * 1.8) / (2 * Math.PI)));
  return Array.from({ length: count }, (_, i) => {
    const a = (i / count) * Math.PI * 2;
    return { x: cx + Math.cos(a) * r, z: cz + Math.sin(a) * r };
  });
}

/**
 * Deterministically builds the 3D GLPI Tech Hub / Datacenter architecture, colliders,
 * procedural texture specs, lighting, and interactable GLPI stations from `WorldPayload`.
 */
export function buildWorldScene(payload: WorldPayload): WorldScene {
  const boxes: SceneBox[] = [];
  const colliders: Box2[] = [];
  const interactables: Interactable[] = [];
  const textures: TextureSpec[] = [
    { id: "floor_hub", kind: "floor_hub" },
    { id: "floor_dc", kind: "floor_dc" },
    { id: "floor_warm", kind: "floor_warm" },
    { id: "wall_panel", kind: "wall_panel" },
    { id: "ceiling_grid", kind: "ceiling_grid" },
    { id: "holo_table", kind: "holo", stats: payload.stats },
    { id: "kpi_hub", kind: "kpi", stats: payload.stats },
  ];

  const H = CEILING_HEIGHT;
  const WT = 0.4;

  const addBox = (b: SceneBox, solid = false) => {
    boxes.push(b);
    if (solid) {
      const halfW = b.rotY && Math.abs(Math.sin(b.rotY)) > 0.7 ? b.d / 2 : b.w / 2;
      const halfD = b.rotY && Math.abs(Math.sin(b.rotY)) > 0.7 ? b.w / 2 : b.d / 2;
      colliders.push({
        minX: b.x - halfW,
        maxX: b.x + halfW,
        minZ: b.z - halfD,
        maxZ: b.z + halfD,
      });
    }
  };

  const addWall = (id: string, x1: number, z1: number, x2: number, z2: number, h = H, yBase = 0) => {
    const cx = (x1 + x2) / 2;
    const cz = (z1 + z2) / 2;
    const dx = Math.abs(x2 - x1);
    const dz = Math.abs(z2 - z1);
    const w = dx >= dz ? dx + WT : WT;
    const d = dz > dx ? dz + WT : WT;
    addBox(
      {
        id,
        x: cx,
        y: yBase + h / 2,
        z: cz,
        w,
        h,
        d,
        color: [0.14, 0.18, 0.26],
        texture: "wall_panel",
        tileScale: 0.28,
      },
      yBase < 2.2,
    );
  };

  const addStrip = (id: string, x: number, y: number, z: number, w: number, h: number, d: number, rgb: readonly [number, number, number]) => {
    addBox({ id, x, y, z, w, h, d, color: rgb, emissive: rgb });
  };

  const addSign = (id: string, x: number, y: number, z: number, rotY: number, title: string, subtitle: string, accent: string, w = 4.8) => {
    const texId = `sign_${id}`;
    textures.push({ id: texId, kind: "sign", title, subtitle, accent });
    addBox({
      id: `mesh_${id}`,
      x,
      y,
      z,
      w,
      h: 0.72,
      d: 0.12,
      rotY,
      color: [0.06, 0.1, 0.17],
      emissive: [0.55, 0.65, 0.78],
      texture: texId,
      frontOnly: true,
    });
  };

  const addPoster = (id: string, x: number, y: number, z: number, rotY: number, title: string, subtitle: string, accent: string, w = 2.6, h = 1.6) => {
    const texId = `poster_${id}`;
    textures.push({ id: texId, kind: "poster", title, subtitle, accent });
    addBox({
      id: `mesh_${id}`,
      x,
      y,
      z,
      w,
      h,
      d: 0.08,
      rotY,
      color: [0.08, 0.1, 0.16],
      emissive: [0.32, 0.36, 0.44],
      texture: texId,
      frontOnly: true,
    });
  };

  const rooms: { wing: WingId; box: Box2; color: string; label: string }[] = [
    { wing: "hub", box: { minX: -11, maxX: 11, minZ: -11, maxZ: 11 }, color: "#38bdf8", label: "HUB" },
    { wing: "datacenter", box: { minX: -13, maxX: 13, minZ: -33, maxZ: -11 }, color: "#0ea5e9", label: "DC" },
    { wing: "warroom", box: { minX: -28, maxX: -11, minZ: -10, maxZ: 10 }, color: "#a78bfa", label: "WAR" },
    { wing: "projects", box: { minX: 11, maxX: 28, minZ: -10, maxZ: 10 }, color: "#34d399", label: "LAB" },
    { wing: "break", box: { minX: -8, maxX: 8, minZ: 11, maxZ: 20 }, color: "#fbbf24", label: "BREAK" },
    { wing: "tribunal", box: { minX: -8, maxX: 8, minZ: 20, maxZ: 32 }, color: "#f43f5e", label: "SLA" },
  ];

  // --- Floors & ceilings ---------------------------------------------------------------
  const addFloorAndCeiling = (id: string, b: Box2, floorTex: string) => {
    const w = b.maxX - b.minX;
    const d = b.maxZ - b.minZ;
    const cx = (b.minX + b.maxX) / 2;
    const cz = (b.minZ + b.maxZ) / 2;
    addBox({
      id: `floor_${id}`,
      x: cx,
      y: -0.1,
      z: cz,
      w,
      h: 0.2,
      d,
      color: [0.16, 0.2, 0.27],
      texture: floorTex,
      topOnly: true,
      tileScale: 0.35,
    });
    addBox({
      id: `ceil_${id}`,
      x: cx,
      y: H + 0.1,
      z: cz,
      w,
      h: 0.2,
      d,
      color: [0.09, 0.12, 0.18],
      emissive: [0.07, 0.1, 0.16],
      texture: "ceiling_grid",
      tileScale: 0.25,
    });
  };

  addFloorAndCeiling("hub", rooms[0]!.box, "floor_hub");
  addFloorAndCeiling("dc", rooms[1]!.box, "floor_dc");
  addFloorAndCeiling("war", rooms[2]!.box, "floor_hub");
  addFloorAndCeiling("lab", rooms[3]!.box, "floor_hub");
  addFloorAndCeiling("break", rooms[4]!.box, "floor_warm");
  addFloorAndCeiling("tribunal", rooms[5]!.box, "floor_hub");
  for (const [id, a] of Object.entries(ARENAS)) {
    addFloorAndCeiling(`arena_${id}`, a.box, id === "chairs" || id === "roulette" ? "floor_warm" : "floor_dc");
  }

  // --- Central Helpdesk Hall perimeter walls (with 4 wide wing portals) ----------------
  // North wall (portal x in [-4, 4])
  addWall("hub_n_l", -11, -11, -4, -11);
  addWall("hub_n_r", 4, -11, 11, -11);
  addWall("hub_n_lintel", -4, -11, 4, -11, H - 3.3, 3.3);
  // South wall (portal x in [-3.2, 3.2])
  addWall("hub_s_l", -11, 11, -3.2, 11);
  addWall("hub_s_r", 3.2, 11, 11, 11);
  addWall("hub_s_lintel", -3.2, 11, 3.2, 11, H - 3.3, 3.3);
  // West wall (portal z in [-3.5, 3.5])
  addWall("hub_w_n", -11, -11, -11, -3.5);
  addWall("hub_w_s", -11, 3.5, -11, 11);
  addWall("hub_w_lintel", -11, -3.5, -11, 3.5, H - 3.3, 3.3);
  // East wall (portal z in [-3.5, 3.5])
  addWall("hub_e_n", 11, -11, 11, -3.5);
  addWall("hub_e_s", 11, 3.5, 11, 11);
  addWall("hub_e_lintel", 11, -3.5, 11, 3.5, H - 3.3, 3.3);

  // --- Datacenter Wing perimeter walls -------------------------------------------------
  addWall("dc_n", -13, -33, 13, -33);
  addWall("dc_w", -13, -33, -13, -11);
  addWall("dc_e", 13, -33, 13, -11);
  addWall("dc_s_l", -13, -11, -11, -11);
  addWall("dc_s_r", 11, -11, 13, -11);

  // --- War Room perimeter walls --------------------------------------------------------
  addWall("war_w", -28, -10, -28, 10);
  addWall("war_n", -28, -10, -11, -10);
  addWall("war_s", -28, 10, -11, 10);

  // --- Project Lab perimeter walls -----------------------------------------------------
  addWall("lab_e", 28, -10, 28, 10);
  addWall("lab_n", 11, -10, 28, -10);
  addWall("lab_s", 11, 10, 28, 10);

  // --- Break Corner perimeter walls ----------------------------------------------------
  // South wall doubles as the Tribunal's north wall; doorway x in [-3, 3].
  addWall("brk_s_l", -8, 20, -3, 20);
  addWall("brk_s_r", 3, 20, 8, 20);
  addWall("brk_s_lintel", -3, 20, 3, 20, H - 3.3, 3.3);
  addWall("brk_w", -8, 11, -8, 20);
  addWall("brk_e", 8, 11, 8, 20);

  // --- SLA Tribunal perimeter walls and arena enclosures (arenas: teleport access only) --
  addWall("tri_w", -8, 20, -8, 32);
  addWall("tri_e", 8, 20, 8, 32);
  addWall("tri_s", -8, 32, 8, 32);
  for (const [id, a] of Object.entries(ARENAS)) {
    const b = a.box;
    addWall(`arena_${id}_n`, b.minX, b.minZ, b.maxX, b.minZ);
    addWall(`arena_${id}_s`, b.minX, b.maxZ, b.maxX, b.maxZ);
    addWall(`arena_${id}_w`, b.minX, b.minZ, b.minX, b.maxZ);
    addWall(`arena_${id}_e`, b.maxX, b.minZ, b.maxX, b.maxZ);
  }

  // --- Architectural pillars, glowing floor lane guides & portal arches ----------------
  for (const [px, pz] of [
    [-4.1, -10.75],
    [4.1, -10.75],
    [-10.75, -3.6],
    [-10.75, 3.6],
    [10.75, -3.6],
    [10.75, 3.6],
    [-3.3, 10.75],
    [3.3, 10.75],
  ] as const) {
    addBox({ id: `pillar_${px}_${pz}`, x: px, y: H / 2, z: pz, w: 0.45, h: H, d: 0.45, color: [0.16, 0.22, 0.32] });
  }

  // Luminous portal neon arch trims
  addStrip("trim_dc_top", 0, 3.32, -10.76, 8.2, 0.1, 0.14, [0.15, 0.78, 1.0]);
  addStrip("trim_war_top", -10.76, 3.32, 0, 0.14, 0.1, 7.2, [0.68, 0.48, 1.0]);
  addStrip("trim_lab_top", 10.76, 3.32, 0, 0.14, 0.1, 7.2, [0.16, 0.86, 0.58]);
  addStrip("trim_brk_top", 0, 3.32, 10.76, 6.6, 0.1, 0.14, [0.98, 0.72, 0.18]);

  // Floor wayfinding LED lanes
  addStrip("lane_n_l", -1.9, 0.012, -10.5, 0.08, 0.02, 34, [0.12, 0.65, 0.95]);
  addStrip("lane_n_r", 1.9, 0.012, -10.5, 0.08, 0.02, 34, [0.12, 0.65, 0.95]);
  addStrip("lane_w", -13.5, 0.012, 0, 14, 0.02, 0.08, [0.62, 0.42, 0.98]);
  addStrip("lane_e", 13.5, 0.012, 0, 14, 0.02, 0.08, [0.14, 0.82, 0.56]);
  addStrip("lane_s", 0, 0.012, 11.5, 0.08, 0.02, 9.5, [0.96, 0.68, 0.16]);

  // Portal header signs
  addSign("dc_portal", 0, 4.05, -10.72, 0, "DATACENTER WING", "REAL GLPI SERVERS & ASSETS", "#38bdf8", 5.6);
  addSign("war_portal", -10.72, 4.05, 0, Math.PI / 2, "WAR ROOM", "CHANGES & PROBLEMS", "#a78bfa", 5.0);
  addSign("lab_portal", 10.72, 4.05, 0, -Math.PI / 2, "PROJECT LAB", "LIVE KANBAN BOARDS", "#34d399", 5.0);
  addSign("brk_portal", 0, 4.05, 10.72, Math.PI, "BREAK CORNER", "COFFEE & 2ND FLOOR PRINTER", "#fbbf24", 5.0);

  // --- Central Command Desk + Suspended Live KPI Billboard -----------------------------
  addBox(
    { id: "hub_desk_base", x: 0, y: 0.48, z: -0.6, w: 3.1, h: 0.96, d: 1.9, color: [0.1, 0.14, 0.22] },
    true,
  );
  addStrip("hub_desk_trim", 0, 0.98, -0.6, 3.18, 0.06, 1.98, [0.22, 0.78, 0.98]);
  // Floating glowing GLPI holo-core above the central desk
  addBox({
    id: "hub_holo_core",
    x: 0,
    y: 1.52,
    z: -0.6,
    w: 0.52,
    h: 0.52,
    d: 0.52,
    rotY: Math.PI / 4,
    color: [0.16, 0.78, 0.98],
    emissive: [0.22, 0.82, 1.0],
    pulse: "holo",
    alpha: 0.82,
  });

  // Suspended Live Hub KPI Billboard (immediately legible from spawn!)
  addBox({
    id: "hub_kpi_screen",
    x: 0,
    y: 3.65,
    z: -1.6,
    w: 5.1,
    h: 1.85,
    d: 0.16,
    color: [0.06, 0.1, 0.17],
    emissive: [0.65, 0.72, 0.82],
    texture: "kpi_hub",
    frontOnly: true,
  });
  addBox({ id: "hub_kpi_cable_l", x: -2.1, y: 4.9, z: -1.6, w: 0.06, h: 0.75, d: 0.06, color: [0.25, 0.3, 0.38] });
  addBox({ id: "hub_kpi_cable_r", x: 2.1, y: 4.9, z: -1.6, w: 0.06, h: 0.75, d: 0.06, color: [0.25, 0.3, 0.38] });

  // --- Central Helpdesk Hall: Real GLPI Ticket Terminals (up to 16) --------------------
  const ticketSlots: readonly { x: number; z: number; rotY: number }[] = [
    // Hero foreground pair visible immediately on spawn, flanking the central holo-desk!
    { x: -4.15, z: 3.4, rotY: 0.48 },
    { x: 4.15, z: 3.4, rotY: -0.48 },
    { x: -5.4, z: 6.1, rotY: 0.72 },
    { x: 5.4, z: 6.1, rotY: -0.72 },
    { x: -8.2, z: 5.6, rotY: 0.65 },
    { x: 8.2, z: 5.6, rotY: -0.65 },
    { x: -8.4, z: 2.4, rotY: 1.12 },
    { x: 8.4, z: 2.4, rotY: -1.12 },
    // North half of the hall
    { x: -5.2, z: -4.8, rotY: 0.95 },
    { x: 5.2, z: -4.8, rotY: -0.95 },
    { x: -5.4, z: -8.0, rotY: 0.65 },
    { x: 5.4, z: -8.0, rotY: -0.65 },
    { x: -8.4, z: -4.8, rotY: 1.1 },
    { x: 8.4, z: -4.8, rotY: -1.1 },
    { x: -8.4, z: -8.0, rotY: 0.65 },
    { x: 8.4, z: -8.0, rotY: -0.65 },
  ];

  const ticketsToPlace: WorldTicket[] =
    payload.tickets.length > 0
      ? payload.tickets.slice(0, ticketSlots.length)
      : [
          {
            id: 0,
            name: "Inbox Zero — All Tickets Resolved!",
            status: 5,
            status_label: "Solved",
            priority: 2,
            priority_label: "Low",
            urgency: 1,
            unassigned: false,
            date_mod: "",
            url: "",
          },
        ];

  ticketsToPlace.forEach((ticket, i) => {
    const slot = ticketSlots[i]!;
    const style = priorityAccent(ticket.priority, ticket.status);
    const texId = `ticket_${i}`;
    const interId = `ticket_${ticket.id || "empty"}_${i}`;
    textures.push({ id: texId, kind: "ticket", ticket, accent: style.hex });

    // Pedestal
    addBox(
      {
        id: `${interId}_desk`,
        x: slot.x,
        y: 0.48,
        z: slot.z,
        w: 1.38,
        h: 0.96,
        d: 0.78,
        rotY: slot.rotY,
        color: [0.11, 0.14, 0.21],
        interactableId: interId,
      },
      true,
    );
    // Priority glow bar along pedestal front
    addBox({
      id: `${interId}_bar`,
      x: slot.x,
      y: 0.98,
      z: slot.z,
      w: 1.4,
      h: 0.06,
      d: 0.8,
      rotY: slot.rotY,
      color: style.rgb,
      emissive: style.rgb,
      pulse: style.urgent ? "urgent" : "none",
      interactableId: interId,
    });
    // Monitor display
    addBox({
      id: `${interId}_screen`,
      x: slot.x,
      y: 1.56,
      z: slot.z,
      w: 1.36,
      h: 0.92,
      d: 0.14,
      rotY: slot.rotY,
      color: [0.06, 0.08, 0.14],
      emissive: [0.68, 0.72, 0.8],
      texture: texId,
      frontOnly: true,
      pulse: style.urgent ? "urgent" : "none",
      interactableId: interId,
    });

    const subtitleParts = [
      ticket.priority_label || `P${ticket.priority}`,
      ticket.status_label || (ticket.status ? `Status ${ticket.status}` : ""),
      ticket.unassigned ? "Unassigned" : "",
    ].filter(Boolean);
    const inter: Interactable = {
      id: interId,
      wing: "hub",
      kind: ticket.id > 0 ? "ticket" : "easteregg",
      badge: ticket.id > 0 ? `Ticket #${ticket.id}` : "Helpdesk",
      title: ticket.name,
      subtitle: subtitleParts.join(" · "),
      meta: ticket.date_mod ? `Updated ${ticket.date_mod}` : "GLPI Helpdesk Hall",
      accent: style.hex,
      bounds: {
        minX: slot.x - 0.85,
        maxX: slot.x + 0.85,
        minY: 0,
        maxY: 2.1,
        minZ: slot.z - 0.85,
        maxZ: slot.z + 0.85,
      },
      center: [slot.x, 1.45, slot.z],
    };
    if (ticket.url) {
      inter.url = ticket.url;
    } else {
      inter.easterEggQuotes = ["Zero open tickets in your scope — enjoy the calm while it lasts!"];
    }
    interactables.push(inter);
  });

  // --- Datacenter Wing: Real GLPI Assets (up to 24 across 4 rows) ----------------------
  const dcSlots: readonly { x: number; z: number; rotY: number }[] = (() => {
    const out: { x: number; z: number; rotY: number }[] = [];
    const zs = [-14.4, -17.3, -20.2, -23.1, -26.0, -28.9];
    // Center aisle rows first so even small inventories populate the main vista!
    for (const z of zs) {
      out.push({ x: -3.9, z, rotY: Math.PI / 2 }); // Left of center aisle, facing East (+X)
      out.push({ x: 3.9, z, rotY: -Math.PI / 2 }); // Right of center aisle, facing West (-X)
    }
    // Outer cold-aisle rows
    for (const z of zs) {
      out.push({ x: -9.8, z, rotY: Math.PI / 2 });
      out.push({ x: 9.8, z, rotY: -Math.PI / 2 });
    }
    return out;
  })();

  const assetsToPlace: WorldAsset[] =
    payload.assets.length > 0
      ? payload.assets.slice(0, dcSlots.length)
      : [
          { itemtype: "Computer", id: 0, name: "STANDBY-RACK-01", serial: "GLPI-DEMO-01", comment: "No visible assets in current scope", url: "" },
          { itemtype: "NetworkEquipment", id: 0, name: "CORE-SW-STANDBY", serial: "GLPI-NET-01", comment: "Standby fabric switch", url: "" },
          { itemtype: "Computer", id: 0, name: "STANDBY-RACK-02", serial: "GLPI-DEMO-02", comment: "Awaiting inventory sync", url: "" },
          { itemtype: "Printer", id: 0, name: "SPOOLER-STANDBY", serial: "GLPI-PRT-01", comment: "Quiet standby spooler", url: "" },
        ];

  assetsToPlace.forEach((asset, i) => {
    const slot = dcSlots[i]!;
    const st = assetStyle(asset.itemtype);
    const texId = `asset_${i}`;
    const interId = `asset_${asset.itemtype}_${asset.id || "empty"}_${i}`;
    textures.push({ id: texId, kind: st.kind, asset, accent: st.accentHex, variant: i });

    addBox(
      {
        id: `${interId}_body`,
        x: slot.x,
        y: st.h / 2,
        z: slot.z,
        w: st.w,
        h: st.h,
        d: st.d,
        rotY: slot.rotY,
        color: st.color,
        emissive: [0.36, 0.44, 0.54],
        texture: texId,
        frontOnly: true,
        pulse: st.kind === "rack" || st.kind === "switch" ? "rack" : "none",
        interactableId: interId,
      },
      true,
    );
    // Glowing top crown indicator bar
    addBox({
      id: `${interId}_top`,
      x: slot.x,
      y: st.h + 0.04,
      z: slot.z,
      w: st.w * 0.85,
      h: 0.07,
      d: st.d * 0.85,
      rotY: slot.rotY,
      color: st.accentRgb,
      emissive: st.accentRgb,
      pulse: "rack",
      interactableId: interId,
    });

    const halfW = Math.max(st.w, st.d) / 2 + 0.15;
    const inter: Interactable = {
      id: interId,
      wing: "datacenter",
      kind: asset.id > 0 ? "asset" : "easteregg",
      badge: asset.id > 0 ? `${asset.itemtype} #${asset.id}` : asset.itemtype,
      title: asset.name,
      subtitle: asset.serial ? `S/N: ${asset.serial}` : asset.itemtype,
      meta: asset.comment || "GLPI Datacenter Wing",
      accent: st.accentHex,
      bounds: {
        minX: slot.x - halfW,
        maxX: slot.x + halfW,
        minY: 0,
        maxY: st.h + 0.15,
        minZ: slot.z - halfW,
        maxZ: slot.z + halfW,
      },
      center: [slot.x, Math.min(1.6, st.h * 0.65), slot.z],
    };
    if (asset.url) {
      inter.url = asset.url;
    } else {
      inter.easterEggQuotes = ["Standby rack humming quietly at 18°C. Add GLPI assets to populate this aisle!"];
    }
    interactables.push(inter);
  });

  // Datacenter cold-aisle overhead cable trays & north wall poster
  addStrip("dc_aisle_l", -6.8, 0.012, -22, 0.08, 0.02, 19, [0.08, 0.72, 0.96]);
  addStrip("dc_aisle_r", 6.8, 0.012, -22, 0.08, 0.02, 19, [0.08, 0.72, 0.96]);
  addPoster(
    "dc_uptime",
    0,
    2.5,
    -32.72,
    0,
    "DATACENTER RULE #1",
    "Never unplug the blinking cable labeled 'DO NOT UNPLUG'",
    "#38bdf8",
    4.6,
    1.8,
  );

  // --- War Room: Holographic Table + Changes (North) & Problems (South) ----------------
  addBox(
    { id: "war_table_base", x: -19.5, y: 0.48, z: 0, w: 4.2, h: 0.96, d: 2.5, color: [0.1, 0.11, 0.19] },
    true,
  );
  addBox({
    id: "war_table_top",
    x: -19.5,
    y: 0.99,
    z: 0,
    w: 4.0,
    h: 0.06,
    d: 2.3,
    color: [0.18, 0.68, 0.96],
    emissive: [0.45, 0.72, 0.98],
    texture: "holo_table",
    topOnly: true,
    pulse: "holo",
  });
  addBox({
    id: "war_holo_proj",
    x: -19.5,
    y: 1.48,
    z: 0,
    w: 1.5,
    h: 0.65,
    d: 0.9,
    rotY: 0.3,
    color: [0.55, 0.45, 0.98],
    emissive: [0.55, 0.45, 0.98],
    pulse: "holo",
    alpha: 0.35,
  });

  // Changes along North wall (max 8)
  const changes = payload.changes.slice(0, 8);
  const warXs = [-12.8, -14.8, -16.8, -18.8, -20.8, -22.8, -24.8, -26.8];
  if (changes.length === 0) {
    addPoster("war_no_changes", -19.5, 2.2, -9.72, 0, "NO OPEN CHANGES", "Change Advisory Board calendar is clear.", "#a78bfa", 4.2, 1.5);
  } else {
    changes.forEach((chg, i) => {
      const x = warXs[i]!;
      const texId = `change_${i}`;
      const interId = `change_${chg.id}_${i}`;
      const accent = "#a78bfa";
      textures.push({ id: texId, kind: "change", change: chg, accent });
      addBox({
        id: `${interId}_screen`,
        x,
        y: 2.15,
        z: -9.68,
        w: 1.76,
        h: 1.32,
        d: 0.14,
        rotY: 0,
        color: [0.09, 0.08, 0.18],
        emissive: [0.64, 0.56, 0.85],
        texture: texId,
        frontOnly: true,
        interactableId: interId,
      });
      const inter: Interactable = {
        id: interId,
        wing: "warroom",
        kind: "change",
        badge: `Change #${chg.id}`,
        title: chg.name,
        subtitle: [chg.priority_label || `P${chg.priority}`, chg.status_label || ""].filter(Boolean).join(" · "),
        meta: "War Room — Change Management",
        accent,
        bounds: { minX: x - 0.95, maxX: x + 0.95, minY: 1.35, maxY: 2.9, minZ: -9.9, maxZ: -9.2 },
        center: [x, 2.15, -9.68],
      };
      if (chg.url) inter.url = chg.url;
      interactables.push(inter);
    });
  }

  // Problems along South wall (max 8)
  const problems = payload.problems.slice(0, 8);
  if (problems.length === 0) {
    addPoster("war_no_problems", -19.5, 2.2, 9.72, Math.PI, "NO OPEN PROBLEMS", "Root causes tamed — zero active problem records.", "#f87171", 4.2, 1.5);
  } else {
    problems.forEach((pb, i) => {
      const x = warXs[i]!;
      const style = priorityAccent(pb.priority, pb.status);
      const texId = `problem_${i}`;
      const interId = `problem_${pb.id}_${i}`;
      textures.push({ id: texId, kind: "problem", problem: pb, accent: style.hex });
      addBox({
        id: `${interId}_screen`,
        x,
        y: 2.15,
        z: 9.68,
        w: 1.76,
        h: 1.32,
        d: 0.14,
        rotY: Math.PI,
        color: [0.16, 0.07, 0.1],
        emissive: [0.76, 0.52, 0.52],
        texture: texId,
        frontOnly: true,
        pulse: style.urgent ? "urgent" : "none",
        interactableId: interId,
      });
      const inter: Interactable = {
        id: interId,
        wing: "warroom",
        kind: "problem",
        badge: `Problem #${pb.id}`,
        title: pb.name,
        subtitle: [pb.priority_label || `P${pb.priority}`, pb.status_label || ""].filter(Boolean).join(" · "),
        meta: "War Room — Root Cause Analysis",
        accent: style.hex,
        bounds: { minX: x - 0.95, maxX: x + 0.95, minY: 1.35, maxY: 2.9, minZ: 9.2, maxZ: 9.9 },
        center: [x, 2.15, 9.68],
      };
      if (pb.url) inter.url = pb.url;
      interactables.push(inter);
    });
  }

  addPoster("war_friday", -27.72, 2.45, 0, Math.PI / 2, "CAB ADVISORY", "Deploying to production on Friday at 17:55? Bold strategy.", "#c084fc", 4.0, 1.7);

  // --- Project Lab: Collaborative Island + Glass Kanban Boards (up to 8) ---------------
  addBox(
    { id: "lab_island", x: 19.5, y: 0.45, z: 0, w: 3.5, h: 0.9, d: 2.0, color: [0.1, 0.16, 0.19] },
    true,
  );
  addStrip("lab_island_trim", 19.5, 0.93, 0, 3.56, 0.06, 2.06, [0.16, 0.85, 0.58]);

  const projects = payload.projects.slice(0, 8);
  const projSlots: readonly { x: number; z: number; rotY: number }[] = [
    // Alternate North and South walls so both sides light up even with 2-4 projects
    { x: 15.0, z: -9.62, rotY: 0 },
    { x: 15.0, z: 9.62, rotY: Math.PI },
    { x: 18.6, z: -9.62, rotY: 0 },
    { x: 18.6, z: 9.62, rotY: Math.PI },
    { x: 22.2, z: -9.62, rotY: 0 },
    { x: 22.2, z: 9.62, rotY: Math.PI },
    { x: 25.6, z: -9.62, rotY: 0 },
    { x: 25.6, z: 9.62, rotY: Math.PI },
  ];

  if (projects.length === 0) {
    addPoster("lab_empty", 19.5, 2.25, -9.72, 0, "PROJECT LAB", "No active GLPI projects in scope — start one to fill the Kanban wall!", "#34d399", 4.8, 1.7);
  } else {
    projects.forEach((proj, i) => {
      const slot = projSlots[i]!;
      const texId = `project_${i}`;
      const interId = `project_${proj.id}_${i}`;
      textures.push({ id: texId, kind: "project", project: proj, accent: "#34d399" });
      addBox({
        id: `${interId}_board`,
        x: slot.x,
        y: 2.15,
        z: slot.z,
        w: 3.05,
        h: 1.82,
        d: 0.12,
        rotY: slot.rotY,
        color: [0.06, 0.15, 0.16],
        emissive: [0.52, 0.78, 0.72],
        texture: texId,
        frontOnly: true,
        interactableId: interId,
      });
      const inter: Interactable = {
        id: interId,
        wing: "projects",
        kind: "project",
        badge: `Project #${proj.id}`,
        title: proj.name,
        subtitle: `${proj.percent_done}% complete`,
        meta: "Project Lab — Kanban Board",
        accent: "#34d399",
        bounds: {
          minX: slot.x - 1.55,
          maxX: slot.x + 1.55,
          minY: 1.2,
          maxY: 3.1,
          minZ: slot.z - 0.35,
          maxZ: slot.z + 0.35,
        },
        center: [slot.x, 2.15, slot.z],
      };
      if (proj.url) inter.url = proj.url;
      interactables.push(inter);
    });
  }

  addPoster("lab_agile", 27.72, 2.45, 0, -Math.PI / 2, "SPRINT 42", "Everything is P1 when nothing is P1. Ship small PRs!", "#34d399", 4.0, 1.7);

  // --- Break Corner: Coffee Machine, 2nd-Floor Printer & Humorous IT Posters -----------
  // Espresso counter & machine
  addBox({ id: "brk_coffee_counter", x: -5.4, y: 0.48, z: 16.8, w: 2.2, h: 0.96, d: 1.1, color: [0.22, 0.16, 0.13] }, true);
  addBox({
    id: "brk_coffee_machine",
    x: -5.4,
    y: 1.32,
    z: 16.8,
    w: 0.75,
    h: 0.72,
    d: 0.62,
    color: [0.12, 0.1, 0.12],
    interactableId: "easter_coffee",
  });
  addStrip("brk_coffee_led", -5.4, 1.56, 16.46, 0.45, 0.08, 0.06, [0.98, 0.62, 0.16]);
  interactables.push({
    id: "easter_coffee",
    wing: "break",
    kind: "easteregg",
    badge: "Break Corner",
    title: "GLPI Hyper-Espresso 9000",
    subtitle: "Virtual caffeine dispenser",
    meta: "Press E for an emergency espresso",
    accent: "#f59e0b",
    easterEggQuotes: COFFEE_QUOTES,
    bounds: { minX: -6.3, maxX: -4.5, minY: 0, maxY: 1.85, minZ: 16.1, maxZ: 17.5 },
    center: [-5.4, 1.32, 16.8],
  });

  // Infamous flaming 2nd-Floor Printer
  addBox({ id: "brk_printer_pedestal", x: 5.4, y: 0.44, z: 16.8, w: 1.7, h: 0.88, d: 1.15, color: [0.24, 0.25, 0.3] }, true);
  addBox({
    id: "brk_printer_body",
    x: 5.4,
    y: 1.24,
    z: 16.8,
    w: 1.4,
    h: 0.72,
    d: 0.95,
    color: [0.32, 0.34, 0.4],
    interactableId: "easter_printer",
  });
  addBox({
    id: "brk_printer_flame",
    x: 5.4,
    y: 1.76,
    z: 16.8,
    w: 0.52,
    h: 0.42,
    d: 0.52,
    rotY: Math.PI / 5,
    color: [1.0, 0.36, 0.08],
    emissive: [1.0, 0.42, 0.08],
    pulse: "fire",
    alpha: 0.85,
    interactableId: "easter_printer",
  });
  interactables.push({
    id: "easter_printer",
    wing: "break",
    kind: "easteregg",
    badge: "Warning · 2nd Floor",
    title: "2nd Floor Printer — Do Not Feed After Midnight",
    subtitle: "PC LOAD LETTER · Cyan low",
    meta: "Press E to inspect the haunted spooler",
    accent: "#ef4444",
    easterEggQuotes: PRINTER_QUOTES,
    bounds: { minX: 4.4, maxX: 6.4, minY: 0, maxY: 2.1, minZ: 16.1, maxZ: 17.6 },
    center: [5.4, 1.3, 16.8],
  });

  // Humorous IT Posters along Break Corner South wall
  addPoster(
    "brk_valkey",
    -4.6,
    2.45,
    19.72,
    Math.PI,
    "TROUBLESHOOTING 101",
    "Have you tried turning Valkey off and on again?",
    "#38bdf8",
    3.1,
    1.7,
  );
  addPoster(
    "brk_printer_sign",
    7.72,
    2.45,
    13.5,
    -Math.PI / 2,
    "2ND FLOOR PRINTER",
    "Do Not Feed After Midnight · Never make eye contact",
    "#ef4444",
    3.1,
    1.7,
  );
  addPoster(
    "brk_dns",
    4.6,
    2.45,
    19.72,
    Math.PI,
    "NETWORK HAIKU",
    "It's not DNS. There's no way it's DNS. It was DNS.",
    "#fbbf24",
    3.1,
    1.7,
  );

  // --- SLA Tribunal: doorway sign, judge's bench & consent lectern ----------------------
  addStrip("trim_tri_top", 0, 3.32, 19.76, 6.6, 0.1, 0.14, [0.96, 0.25, 0.37]);
  addSign("tri_portal", 0, 4.05, 19.72, Math.PI, "SLA Tribunal", "BREACHED TICKETS ON TRIAL", "#f43f5e", 5.0);
  addBox({ id: "tri_bench", x: 0, y: 0.7, z: 29.6, w: 5.2, h: 1.4, d: 1.3, color: [0.2, 0.12, 0.13] }, true);
  addStrip("tri_bench_trim", 0, 1.43, 29.6, 5.3, 0.06, 1.4, [0.96, 0.25, 0.37]);
  addBox({ id: "tri_bench_back", x: 0, y: 1.9, z: 31.5, w: 2.2, h: 3.8, d: 0.3, color: [0.16, 0.1, 0.12], emissive: [0.12, 0.04, 0.06] });
  addBox({ id: "tri_lectern_stem", x: 0, y: 0.5, z: 24.5, w: 0.5, h: 1.0, d: 0.4, color: [0.18, 0.12, 0.14] }, true);
  addBox({
    id: "tri_lectern_top",
    x: 0,
    y: 1.12,
    z: 24.5,
    w: 0.95,
    h: 0.24,
    d: 0.7,
    rotY: 0,
    color: [0.96, 0.25, 0.37],
    emissive: [0.6, 0.12, 0.2],
    interactableId: "tribunal-consent",
  });
  interactables.push({
    id: "tribunal-consent",
    wing: "tribunal",
    kind: "easteregg",
    badge: "SLA Tribunal",
    title: "Consent Lectern",
    subtitle: "Opt in to stand trial",
    meta: "Press E to give or withdraw your consent",
    accent: "#f43f5e",
    bounds: { minX: -0.6, maxX: 0.6, minY: 0, maxY: 1.4, minZ: 24.1, maxZ: 24.9 },
    center: [0, 1.1, 24.5],
  });

  // --- Dynamic Wing Accent Point Lights ------------------------------------------------
  const hasUrgent = payload.stats.urgent_tickets > 0 || payload.tickets.some((t) => t.priority >= 5 && t.status < 5);
  const lights: PointLight[] = [
    { x: 0, y: 4.3, z: 2.5, color: [0.55, 0.82, 1.0], intensity: 1.55, radius: 22 },
    { x: 0, y: 4.3, z: -21.5, color: [0.22, 0.72, 1.0], intensity: 1.65, radius: 24 },
    { x: -19.5, y: 4.2, z: 0, color: [0.76, 0.56, 1.0], intensity: 1.5, radius: 20 },
    { x: 19.5, y: 4.2, z: 0, color: [0.35, 0.95, 0.74], intensity: 1.5, radius: 20 },
    { x: 0, y: 4.0, z: 15.8, color: [1.0, 0.76, 0.42], intensity: 1.45, radius: 17 },
    {
      x: hasUrgent ? -5.0 : 0,
      y: 3.6,
      z: hasUrgent ? 4.8 : -7.5,
      color: hasUrgent ? [1.0, 0.25, 0.25] : [0.35, 0.75, 0.98],
      intensity: hasUrgent ? 1.05 : 0.85,
      radius: 14,
    },
    { x: 0, y: 4.0, z: 26, color: [1.0, 0.45, 0.55], intensity: 1.4, radius: 17 },
    ...Object.values(ARENAS).map((a) => ({
      x: (a.box.minX + a.box.maxX) / 2,
      y: 4.2,
      z: (a.box.minZ + a.box.maxZ) / 2,
      color: [0.9, 0.85, 1.0] as [number, number, number],
      intensity: 1.5,
      radius: 22,
    })),
  ];

  const spawns: Record<WingId, SpawnPoint> = {
    hub: { wing: "hub", x: 0, y: EYE_HEIGHT, z: 8.6, yaw: 0 },
    datacenter: { wing: "datacenter", x: 0, y: EYE_HEIGHT, z: -12.8, yaw: 0 },
    warroom: { wing: "warroom", x: -13.0, y: EYE_HEIGHT, z: 0, yaw: Math.PI / 2 },
    projects: { wing: "projects", x: 13.0, y: EYE_HEIGHT, z: 0, yaw: -Math.PI / 2 },
    break: { wing: "break", x: 0, y: EYE_HEIGHT, z: 12.8, yaw: Math.PI },
    tribunal: { wing: "tribunal", x: 0, y: EYE_HEIGHT, z: 22.2, yaw: Math.PI },
  };

  return {
    boxes,
    colliders,
    interactables,
    textures,
    lights,
    spawns,
    bounds: { minX: -58, maxX: 58, minZ: -33, maxZ: 34 },
    rooms,
  };
}

/** Determines which wing contains `(x, z)`. */
export function wingAt(scene: WorldScene, x: number, z: number): WingId {
  for (const room of scene.rooms) {
    if (x >= room.box.minX && x <= room.box.maxX && z >= room.box.minZ && z <= room.box.maxZ) {
      return room.wing;
    }
  }
  return "hub";
}

function collidesAt(x: number, z: number, radius: number, colliders: readonly Box2[]): boolean {
  for (const c of colliders) {
    if (x + radius > c.minX && x - radius < c.maxX && z + radius > c.minZ && z - radius < c.maxZ) {
      return true;
    }
  }
  return false;
}

export function clampCoord(v: number, limit = WORLD_COORD_LIMIT): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(-limit, Math.min(limit, v));
}

/**
 * Resolves horizontal player movement with smooth sliding against AABB wall/furniture
 * colliders and strict world coordinate bounds clamping.
 */
export function moveWithCollisions(
  x: number,
  z: number,
  dx: number,
  dz: number,
  colliders: readonly Box2[],
  bounds: Box2,
  radius = PLAYER_RADIUS,
): { x: number; z: number } {
  const minX = Math.max(-WORLD_COORD_LIMIT, bounds.minX + radius);
  const maxX = Math.min(WORLD_COORD_LIMIT, bounds.maxX - radius);
  const minZ = Math.max(-WORLD_COORD_LIMIT, bounds.minZ + radius);
  const maxZ = Math.min(WORLD_COORD_LIMIT, bounds.maxZ - radius);

  if (!Number.isFinite(x) || !Number.isFinite(z)) {
    return { x: 0, z: 0 };
  }
  const sdx = Number.isFinite(dx) ? dx : 0;
  const sdz = Number.isFinite(dz) ? dz : 0;
  const dist = Math.hypot(sdx, sdz);
  const steps = Math.max(1, Math.min(64, Math.ceil(dist / Math.max(0.15, radius * 0.4))));
  const sx = sdx / steps;
  const sz = sdz / steps;

  let cx = x;
  let cz = z;
  for (let i = 0; i < steps; i++) {
    const tryX = Math.max(minX, Math.min(maxX, cx + sx));
    if (!collidesAt(tryX, cz, radius, colliders)) {
      cx = tryX;
    }
    const tryZ = Math.max(minZ, Math.min(maxZ, cz + sz));
    if (!collidesAt(cx, tryZ, radius, colliders)) {
      cz = tryZ;
    }
  }
  return { x: clampCoord(cx), z: clampCoord(cz) };
}

/** Ray-AABB slab intersection returning hit distance, or `null` if no hit. */
function rayBoxDistance(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  box: Box3,
  maxDist: number,
): number | null {
  let tMin = 0;
  let tMax = maxDist;

  const axis = (o: number, d: number, min: number, max: number): boolean => {
    if (Math.abs(d) < 1e-6) {
      return o >= min && o <= max;
    }
    let t1 = (min - o) / d;
    let t2 = (max - o) / d;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    tMin = Math.max(tMin, t1);
    tMax = Math.min(tMax, t2);
    return tMin <= tMax;
  };

  if (!axis(ox, dx, box.minX, box.maxX)) return null;
  if (!axis(oy, dy, box.minY, box.maxY)) return null;
  if (!axis(oz, dz, box.minZ, box.maxZ)) return null;
  return tMin >= 0 && tMin <= maxDist ? tMin : null;
}

/** Picks the closest interactable targeted by the player's crosshair ray. */
export function pickInteractable(
  origin: readonly [number, number, number],
  yaw: number,
  pitch: number,
  interactables: readonly Interactable[],
  maxDist = 7.5,
): Interactable | null {
  const cp = Math.cos(pitch);
  const dx = -Math.sin(yaw) * cp;
  const dy = Math.sin(pitch);
  const dz = -Math.cos(yaw) * cp;

  let best: Interactable | null = null;
  let bestDist = maxDist;
  for (const item of interactables) {
    const dist = rayBoxDistance(origin[0], origin[1], origin[2], dx, dy, dz, item.bounds, bestDist);
    if (dist !== null && dist < bestDist) {
      bestDist = dist;
      best = item;
    }
  }
  return best;
}
