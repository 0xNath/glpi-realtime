import type { WorldEmote } from "../protocol.ts";
import type { WingId } from "./types.ts";

export interface WorldLabels {
  brand: string;
  back: string;
  loading: string;
  loadError: string;
  retry: string;
  soloMode: string;
  connectingMode: string;
  liveMode: (count: number) => string;
  wings: Record<WingId, string>;
  wingShort: Record<WingId, string>;
  openInGlpi: string;
  interactPrompt: string;
  clickToExplore: string;
  pointerLocked: string;
  fallback2d: string;
  controlsHint: string;
  toggleHelp: string;
  emotes: Record<WorldEmote, { icon: string; label: string }>;
  youEmoted: (label: string) => string;
  peerJoined: (name: string) => string;
}

const FR: WorldLabels = {
  brand: "GLPI Tech Hub 3D",
  back: "Retour à GLPI",
  loading: "Initialisation du Datacenter GLPI…",
  loadError: "Impossible de charger les données du Tech Hub.",
  retry: "Réessayer",
  soloMode: "Mode solo",
  connectingMode: "Connexion temps réel…",
  liveMode: (n) => (n > 1 ? `En direct — ${n} techniciens` : "En direct — 1 technicien"),
  wings: {
    hub: "Hall Helpdesk",
    datacenter: "Aile Datacenter",
    warroom: "War Room",
    projects: "Labo Projets",
    break: "Coin Pause",
    tribunal: "Tribunal SLA",
  },
  wingShort: {
    hub: "Hall",
    datacenter: "Datacenter",
    warroom: "War Room",
    projects: "Projets",
    break: "Pause",
    tribunal: "Tribunal",
  },
  openInGlpi: "Ouvrir dans GLPI",
  interactPrompt: "Interagir",
  clickToExplore: "Cliquez pour regarder (ou glissez) · ZQSD / WASD / Flèches pour marcher",
  pointerLocked: "Échap pour libérer le curseur · E pour ouvrir",
  fallback2d: "Vue 2.5D de secours (WebGL2 indisponible)",
  controlsHint: "ZQSD / WASD / ↑↓←→ Déplacer · Shift Courir · Clic / Glisser Regarder · E Ouvrir · 1-4 Émotes · H Aide",
  toggleHelp: "Aide",
  emotes: {
    wave: { icon: "👋", label: "Saluer" },
    coffee: { icon: "☕", label: "Café" },
    alert: { icon: "🚨", label: "Alerte P1" },
    celebrate: { icon: "🎉", label: "Résolu !" },
  },
  youEmoted: (label) => `Émote : ${label}`,
  peerJoined: (name) => `${name} a rejoint le Tech Hub`,
};

const EN: WorldLabels = {
  brand: "GLPI Tech Hub 3D",
  back: "Back to GLPI",
  loading: "Booting GLPI Tech Hub…",
  loadError: "Unable to load Tech Hub data.",
  retry: "Retry",
  soloMode: "Solo mode",
  connectingMode: "Connecting live…",
  liveMode: (n) => (n > 1 ? `Live — ${n} technicians` : "Live — 1 technician"),
  wings: {
    hub: "Central Helpdesk Hall",
    datacenter: "Datacenter Wing",
    warroom: "War Room",
    projects: "Project Lab",
    break: "Break Corner",
    tribunal: "SLA Tribunal",
  },
  wingShort: {
    hub: "Hub",
    datacenter: "Datacenter",
    warroom: "War Room",
    projects: "Projects",
    break: "Break",
    tribunal: "Tribunal",
  },
  openInGlpi: "Open in GLPI",
  interactPrompt: "Interact",
  clickToExplore: "Click to look (or drag) · WASD / ZQSD / Arrows to walk",
  pointerLocked: "Esc to release cursor · E to open",
  fallback2d: "2.5D fallback view (WebGL2 unavailable)",
  controlsHint: "WASD / ZQSD / ↑↓←→ Move · Shift Sprint · Click / Drag Look · E Open · 1-4 Emotes · H Help",
  toggleHelp: "Help",
  emotes: {
    wave: { icon: "👋", label: "Wave" },
    coffee: { icon: "☕", label: "Coffee" },
    alert: { icon: "🚨", label: "P1 Alert" },
    celebrate: { icon: "🎉", label: "Solved!" },
  },
  youEmoted: (label) => `Emote: ${label}`,
  peerJoined: (name) => `${name} entered the Tech Hub`,
};

export function worldLabels(lang: string): WorldLabels {
  return lang.trim().slice(0, 2).toLowerCase() === "fr" ? FR : EN;
}
