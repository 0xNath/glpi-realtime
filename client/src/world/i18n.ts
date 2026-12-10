import type { WorldEmote } from "../protocol.ts";
import type { GameHudKey, GameId } from "./games/types.ts";
import type { WingId } from "./types.ts";

export interface HudParams {
  /** Name of the player the line names. */
  who: string;
  /** 1-based round and round count. */
  round: number;
  rounds: number;
}

export interface TribunalLabels {
  consentTitle: string;
  /** With `tribunal_assign` on: the loser is assigned the ticket. */
  consentText: string;
  /** With `tribunal_assign` off: the loser is only shown the ticket. */
  consentTextOpenOnly: string;
  consentButton: string;
  consentDecline: string;
  joinFailed: string;
  lobbyTitle: string;
  lobbyWaiting: string;
  lobbyStartsIn: (s: number) => string;
  lobbyWithdraw: string;
  countdown: (game: string, s: number) => string;
  games: Record<GameId, { title: string; rules: string }>;
  hud: Record<GameHudKey, (p: HudParams) => string>;
  sentenced: (name: string) => string;
  sentencedSelf: string;
  classified: (id: number) => string;
  acquittedAll: string;
  overdueBy: (ms: number) => string;
  acceptButton: string;
  accepting: string;
  assigned: string;
  openOnly: string;
  noJurisdiction: string;
  acquitted: string;
  acceptFailed: string;
  openTicket: string;
  closeVerdict: string;
  done: string;
  closed: string;
  /** The WebSocket server refused `world_game` (older than the plugin). */
  needsNewerServer: string;
}

/** "3 d 4 h", "2 h 5 min", "12 min" with the language's day unit. */
function duration(ms: number, day: string): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  if (d > 0) return `${d} ${day} ${h} h`;
  if (h > 0) return `${h} h ${m} min`;
  return `${m} min`;
}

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
  tribunal: TribunalLabels;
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
  tribunal: {
    consentTitle: "Tribunal SLA",
    consentText: "Un mini-jeu entre collègues d'un même groupe. Le perdant hérite du ticket le plus en retard du groupe.",
    consentTextOpenOnly: "Un mini-jeu entre collègues d'un même groupe. Le perdant se voit présenter le ticket le plus en retard du groupe.",
    consentButton: "Je joue, j'accepte le verdict",
    consentDecline: "Pas aujourd'hui",
    joinFailed: "Le greffe n'a pas pu enregistrer votre consentement. Réessayez.",
    lobbyTitle: "Salle d'audience",
    lobbyWaiting: "En attente d'un collègue d'un groupe commun…",
    lobbyStartsIn: (s) => `L'audience commence dans ${s} s`,
    lobbyWithdraw: "E au pupitre pour retirer votre consentement",
    countdown: (game, s) => `${game} — début dans ${s} s`,
    games: {
      potato: { title: "Patate chaude", rules: "Le ticket en retard brûle : touchez un collègue et appuyez sur E pour le passer. Qui le tient à l'explosion perd." },
      chairs: { title: "Chaises musicales", rules: "Une chaise de moins que de joueurs. Quand la musique s'arrête, asseyez-vous ! Qui reste debout perd." },
      phone: { title: "Le téléphone sonne", rules: "Quand ça sonne, appuyez sur E. Le plus lent sur l'ensemble des manches perd." },
      roulette: { title: "Roulette SLA", rules: "Aucun talent requis. À votre tour, E pour tirer (ou attendez). Le destin décide." },
    },
    hud: {
      ready: () => "Préparez-vous",
      potatoSelf: () => "Vous tenez le ticket en retard : touchez un collègue et appuyez sur E",
      potatoOther: (p) => `Porteur : ${p.who}`,
      chairsMusic: () => "La musique joue… tournez autour des chaises",
      chairsSit: () => "La musique s'est arrêtée : asseyez-vous !",
      chairsSeated: () => "Assis !",
      phoneWait: (p) => `Manche ${p.round}/${p.rounds} : attendez la sonnerie…`,
      phoneRing: (p) => `Manche ${p.round}/${p.rounds} : DRING ! Appuyez sur E`,
      phoneCounting: () => "Le greffe compte les temps…",
      rouletteSelf: () => "À vous : E pour tirer",
      rouletteOther: (p) => `Au tour de ${p.who}`,
    },
    sentenced: (name) => `${name} est condamné(e) par le Tribunal SLA`,
    sentencedSelf: "Le Tribunal SLA vous condamne",
    classified: (id) => `Ticket n°${id} — classifié`,
    acquittedAll: "Le Tribunal acquitte tout le monde : aucun ticket en retard",
    overdueBy: (ms) => `En retard de ${duration(ms, "j")}`,
    acceptButton: "J'accepte ma mission",
    accepting: "Le greffe enregistre…",
    assigned: "Le ticket est à vous. Bon courage.",
    openOnly: "L'attribution est désactivée ici : le ticket s'ouvre dans un nouvel onglet.",
    noJurisdiction: "Le Tribunal se déclare incompétent : ce ticket n'est pas pour vous. Affaire classée.",
    acquitted: "Acquitté(e) ! Quelqu'un s'est déjà occupé du ticket.",
    acceptFailed: "Le greffier a perdu le dossier. Réessayez.",
    openTicket: "Ouvrir le ticket",
    closeVerdict: "Fermer (Échap)",
    done: "Retour au Tribunal. E au pupitre pour rejouer.",
    closed: "Le Tribunal est fermé : les archives du greffe sont indisponibles.",
    needsNewerServer: "Le Tribunal a besoin d'un serveur temps réel plus récent.",
  },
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
  tribunal: {
    consentTitle: "SLA Tribunal",
    consentText: "A mini-game among colleagues of one group. The loser inherits the group's most overdue ticket.",
    consentTextOpenOnly: "A mini-game among colleagues of one group. The loser is shown the group's most overdue ticket.",
    consentButton: "I play, I accept the verdict",
    consentDecline: "Not today",
    joinFailed: "The clerk could not record your consent. Try again.",
    lobbyTitle: "Courtroom",
    lobbyWaiting: "Waiting for a colleague from a common group…",
    lobbyStartsIn: (s) => `The hearing starts in ${s} s`,
    lobbyWithdraw: "E at the lectern to withdraw your consent",
    countdown: (game, s) => `${game} — starts in ${s} s`,
    games: {
      potato: { title: "Hot potato", rules: "The overdue ticket burns: touch a colleague and press E to pass it. Whoever holds it when it explodes loses." },
      chairs: { title: "Musical chairs", rules: "One chair fewer than players. When the music stops, sit down! Whoever is left standing loses." },
      phone: { title: "The phone rings", rules: "When it rings, press E. The slowest over all rounds loses." },
      roulette: { title: "SLA roulette", rules: "No skill needed. On your turn, press E to pull (or wait). Fate decides." },
    },
    hud: {
      ready: () => "Get ready",
      potatoSelf: () => "You hold the overdue ticket: touch a colleague and press E",
      potatoOther: (p) => `Holder: ${p.who}`,
      chairsMusic: () => "The music plays… walk around the chairs",
      chairsSit: () => "The music stopped: sit down!",
      chairsSeated: () => "Seated!",
      phoneWait: (p) => `Round ${p.round}/${p.rounds}: wait for the ring…`,
      phoneRing: (p) => `Round ${p.round}/${p.rounds}: RING! Press E`,
      phoneCounting: () => "The clerk is counting the times…",
      rouletteSelf: () => "Your turn: press E to pull",
      rouletteOther: (p) => `${p.who}'s turn`,
    },
    sentenced: (name) => `${name} is sentenced by the SLA Tribunal`,
    sentencedSelf: "The SLA Tribunal sentences you",
    classified: (id) => `Ticket #${id} — classified`,
    acquittedAll: "The Tribunal acquits everyone: no overdue ticket",
    overdueBy: (ms) => `Overdue by ${duration(ms, "d")}`,
    acceptButton: "I accept my mission",
    accepting: "The clerk is filing…",
    assigned: "The ticket is yours. Godspeed.",
    openOnly: "Assignment is off here: the ticket opens in a new tab.",
    noJurisdiction: "The Tribunal lacks jurisdiction: this ticket is not yours to take. Case dismissed.",
    acquitted: "Acquitted! Someone already took care of the ticket.",
    acceptFailed: "The clerk lost the file. Try again.",
    openTicket: "Open the ticket",
    closeVerdict: "Close (Esc)",
    done: "Back at the Tribunal. E at the lectern to play again.",
    closed: "The Tribunal is closed: the clerk's records are unavailable.",
    needsNewerServer: "The Tribunal needs a newer server.",
  },
};

export function worldLabels(lang: string): WorldLabels {
  return lang.trim().slice(0, 2).toLowerCase() === "fr" ? FR : EN;
}
