import { chairPositions, ARENAS } from "./layout.ts";
import { createGame, currentReferee, GAME_DURATION_CAP_MS, type Game, type GameId, type PlayerPos } from "./games/index.ts";
import { worldLabels, type WorldLabels } from "./i18n.ts";
import type { WorldGameEvent, WorldNetwork } from "./network.ts";
import type { AcceptReply, TribunalClient, TribunalMatch, TribunalState } from "./tribunal.ts";

export type FlowPhase = "outside" | "consent" | "lobby" | "countdown" | "playing" | "verdict" | "done" | "closed";

/** Verdict staging timeline, from GLPI's verdict: lights down, drum roll, reveal. */
export const DIM_MS = 1_500;
export const DRUM_MS = 1_800;
/** Everyone goes back to the Tribunal this long after the verdict. */
export const RETURN_MS = 12_000;
/** Spacing of the referee's verdict retries after a rejected post. */
export const VERDICT_RETRY_MS = 1_000;
/** No verdict this long after the game's cap: give up and go home. */
export const NO_VERDICT_GRACE_MS = 30_000;
/** A match first seen later than this after its start is not joined (reload, second tab). */
export const LATE_JOIN_MS = 2_000;

export type VerdictStage = "dim" | "drum" | "reveal";

export interface FlowVerdictView {
  loserId: number;
  loserName: string;
  headline: string;
  /** `#id — name`, the classified line, or the acquittal when no ticket was drawn. */
  ticketLabel: string;
  /** Overdue duration line (empty without a ticket). */
  overdue: string;
  isSelf: boolean;
  stage: VerdictStage;
  /** 0 → 1 while the lights go down; 1 afterwards until the return. */
  dim: number;
  canAccept: boolean;
  canClose: boolean;
}

export interface FlowView {
  phase: FlowPhase;
  game: GameId | null;
  gameTitle: string | null;
  gameRules: string | null;
  lobbyNames: string[];
  countdownS: number | null;
  hud: { title: string; detail: string; secondsLeft: number | null } | null;
  verdict: FlowVerdictView | null;
  accepting: boolean;
  acceptOutcome: { ok: boolean; text: string; openUrl: string | null } | null;
  caps: number[];
  /** The consent prompt's text: with assignment off, the loser is only shown the ticket. */
  consentText: string;
  error: string | null;
}

export interface FlowOptions {
  selfId: number;
  tribunal: Pick<TribunalClient, "join" | "leave" | "verdict" | "accept" | "setInside" | "setLobby">;
  /** `presentUserIds()` is called without a time: presence is on the network's own clock. */
  net: Pick<WorldNetwork, "sendGame" | "presentUserIds" | "gameRejected">;
  teleport: (x: number, z: number, yaw: number) => void;
  /** GLPI's clock (`TribunalClient.serverNow`): match times come from GLPI, not the browser. */
  now: () => number;
  labels?: WorldLabels;
  /** Where players go back after a match (the Tribunal's spawn). */
  home?: { x: number; z: number; yaw: number };
  /** Called once at the reveal on the clients of players who did not lose. */
  onCelebrate?: () => void;
}

interface Running {
  match: TribunalMatch;
  players: number[];
  names: Map<number, string>;
  game: Game;
  verdictPosted: boolean;
  verdictInFlight: boolean;
  verdictRetryAtMs: number;
  loser: number | null;
  verdictAtMs: number;
  celebrated: boolean;
}

/** The loser's verdict, open until they accept (whatever the phase), while GLPI keeps the match. */
interface Sentence {
  match: TribunalMatch;
  names: Map<number, string>;
  hidden: boolean;
  answered: boolean;
  outcome: FlowView["acceptOutcome"];
}

/**
 * The SLA Tribunal as one client sees it: consent, lobby, the match (teleport, game, the
 * referee's verdict post), the verdict staging and the return. No DOM, WebGL or audio:
 * `staging.ts` renders `view()`, `index.ts` feeds states, frames, ticks and keys.
 */
export class TribunalFlow {
  private readonly o: FlowOptions;
  private readonly t: WorldLabels["tribunal"];
  private readonly home: { x: number; z: number; yaw: number };
  private phase: FlowPhase = "outside";
  private inRoom = false;
  private available: boolean | null = null;
  private lobby: string[] = [];
  private startsInMs: number | null = null;
  private stateAtMs = 0;
  private caps: number[] = [];
  private assignEnabled = false;
  private error: string | null = null;
  private run: Running | null = null;
  /** True while join() is in flight: GLPI may still answer with the previous match. */
  private joining = false;
  /** Matches already played (their record outlives them in GLPI). */
  private readonly seen = new Set<string>();
  private accepting = false;
  private sentence: Sentence | null = null;
  /** Matches whose accept got a reply: never offered again. */
  private readonly answered = new Set<string>();
  /** A non-loser closed the staging overlay of the current match. */
  private verdictClosed = false;
  private positions = new Map<number, PlayerPos>();

  constructor(opts: FlowOptions) {
    this.o = opts;
    this.t = (opts.labels ?? worldLabels("en")).tribunal;
    this.home = opts.home ?? { x: 0, z: 22.2, yaw: Math.PI };
  }

  enterRoom(): void {
    this.inRoom = true;
    if (this.phase === "outside") this.phase = this.available === false ? "closed" : "consent";
    this.syncPolling();
  }

  /** Walking out of the room; a match in progress (arenas are outside it) is not abandoned. */
  leaveRoom(): void {
    this.inRoom = false;
    if (this.phase === "lobby") void this.o.tribunal.leave().catch(() => undefined);
    if (this.phase === "consent" || this.phase === "lobby" || this.phase === "closed" || this.phase === "done") {
      this.phase = "outside";
      this.error = null;
    }
    this.syncPolling();
  }

  /** The lectern: (re)opens the consent prompt (and a hidden pending accept), or withdraws a consent given. */
  lectern(): void {
    if (this.sentence) this.sentence.hidden = false;
    if (this.phase === "lobby") {
      void this.o.tribunal.leave().catch(() => undefined);
      this.phase = "consent";
    } else if (this.phase === "outside" || this.phase === "done") {
      this.phase = this.available === false ? "closed" : "consent";
    }
    this.syncPolling();
  }

  /** "Not today": hides the prompt; the lectern brings it back. */
  dismiss(): void {
    if (this.phase === "consent") this.phase = "outside";
    this.error = null;
  }

  async consent(): Promise<void> {
    if (this.phase !== "consent") return;
    this.error = null;
    this.phase = "lobby";
    this.run = null;
    this.lobby = [];
    this.startsInMs = null;
    this.syncPolling();
    this.joining = true;
    try {
      await this.o.tribunal.join();
    } catch {
      if (this.phase === "lobby") {
        this.phase = "consent";
        this.error = this.t.joinFailed;
        this.syncPolling();
      }
    } finally {
      this.joining = false;
    }
  }

  onState(s: TribunalState): void {
    this.stateAtMs = this.o.now();
    if (!s.available) {
      this.available = false;
      if (this.run && this.phase !== "done") this.abort();
      if (this.inRoom && (this.phase === "consent" || this.phase === "lobby" || this.phase === "outside" || this.phase === "done")) this.phase = "closed";
      this.syncPolling();
      return;
    }
    const wasClosed = this.available === false;
    this.available = true;
    if (this.phase === "closed") this.phase = this.inRoom ? "consent" : "outside";
    else if (wasClosed && this.inRoom && this.phase === "outside") this.phase = "consent";
    this.caps = s.caps ?? [];
    this.assignEnabled = s.assign_enabled === true;
    this.lobby = (s.lobby ?? []).map((p) => p.name);
    this.startsInMs = s.starts_in_ms ?? null;

    const m = s.match ?? null;
    this.syncSentence(s, m);
    if (this.phase === "lobby" && m && !this.seen.has(m.id)) {
      this.seen.add(m.id);
      // Only a match this flow sees from its start: a reload or a second tab must never
      // teleport into, or referee, a match whose game it did not run.
      if (!s.verdict && m.starts_at >= this.o.now() - LATE_JOIN_MS) {
        this.start(m);
      } else if (this.joining || (s.lobby ?? []).some((p) => p.id === this.o.selfId)) {
        // A leftover from an earlier match (GLPI keeps it until join() replaces it, or lists
        // this user in its lobby already): keep waiting for the next one.
      } else {
        // GLPI took this user out of the lobby for that match: never wait there for another.
        this.phase = this.inRoom ? "consent" : "outside";
        this.syncPolling();
      }
      return;
    }
    const run = this.run;
    if (!run || !(this.phase === "countdown" || this.phase === "playing" || this.phase === "verdict")) return;
    if (!m || m.id !== run.match.id) {
      // The match vanished (expired, Valkey flushed): go home.
      this.abort();
      return;
    }
    if (s.verdict && run.loser === null && (this.phase === "countdown" || this.phase === "playing")) {
      run.loser = s.verdict.loser;
      run.verdictAtMs = this.o.now();
      this.phase = "verdict";
    }
  }

  onGame(ev: WorldGameEvent): void {
    const run = this.run;
    if (!run || ev.m !== run.match.id || this.phase !== "playing") return;
    run.game.receive({ from: ev.fromUserId, k: ev.k, a: ev.a }, this.o.now());
  }

  tick(nowMs: number, positions: Map<number, PlayerPos>): void {
    this.positions = positions;
    const run = this.run;
    if (!run) return;
    if (this.phase === "countdown" && nowMs >= run.match.starts_at) {
      const i = run.players.indexOf(this.o.selfId);
      const sp = ARENAS[run.match.game].spawn(Math.max(0, i), run.players.length);
      this.o.teleport(sp.x, sp.z, sp.yaw);
      this.phase = "playing";
    }
    if (this.phase === "playing") {
      for (const out of run.game.tick(nowMs, positions)) this.o.net.sendGame(run.match.id, out.k, out.a);
      this.maybePostVerdict(run, nowMs);
      if (nowMs >= run.match.starts_at + GAME_DURATION_CAP_MS + NO_VERDICT_GRACE_MS) this.abort();
      return;
    }
    if (this.phase === "verdict") {
      const t = nowMs - run.verdictAtMs;
      if (t >= DIM_MS + DRUM_MS && !run.celebrated) {
        run.celebrated = true;
        if (run.loser !== this.o.selfId) this.o.onCelebrate?.();
      }
      if (t >= RETURN_MS) {
        this.o.teleport(this.home.x, this.home.z, this.home.yaw);
        this.phase = "done";
        this.syncPolling();
      }
    }
  }

  /** The E key: the game's action while playing. True when the flow used it. */
  action(): boolean {
    const run = this.run;
    if (!run || this.phase !== "playing") return false;
    const self = this.positions.get(this.o.selfId) ?? { x: 0, z: 0 };
    const out = run.game.input("action", this.o.now(), self);
    if (out) this.o.net.sendGame(run.match.id, out.k, out.a);
    return true;
  }

  async acceptMission(): Promise<AcceptReply> {
    const sen = this.sentence;
    if (!sen || sen.answered || this.accepting) return { ok: false };
    this.accepting = true;
    const reply = await this.o.tribunal.accept(sen.match.id);
    this.accepting = false;
    if (reply.ok) {
      sen.answered = true;
      this.answered.add(sen.match.id);
    }
    const opens = reply.ok && (reply.outcome === "assigned" || reply.outcome === "open_only") && !!reply.url;
    sen.outcome = {
      ok: reply.ok,
      text: !reply.ok
        ? this.t.acceptFailed
        : reply.outcome === "assigned"
          ? this.t.assigned
          : reply.outcome === "open_only"
            ? this.t.openOnly
            : reply.outcome === "no_jurisdiction"
              ? this.t.noJurisdiction
              : this.t.acquitted,
      openUrl: opens ? (reply.url as string) : null,
    };
    return reply;
  }

  /**
   * Escape / close button: always for the others; for the loser once the staging is over.
   * A pending accept is only hidden (the lectern shows it again); an answered one ends.
   */
  closeVerdict(): void {
    const v = this.verdictView(this.o.now());
    if (!v?.canClose) return;
    if (this.phase === "verdict") {
      this.verdictClosed = true;
      return;
    }
    const sen = this.sentence;
    if (!sen) return;
    if (sen.answered) this.sentence = null;
    else sen.hidden = true;
  }

  view(): FlowView {
    const now = this.o.now();
    const run = this.run;
    const inMatch = !!run && (this.phase === "countdown" || this.phase === "playing" || this.phase === "verdict");
    const game = inMatch ? run.match.game : null;
    let countdownS: number | null = null;
    if (this.phase === "lobby" && this.startsInMs !== null) {
      countdownS = Math.max(0, Math.ceil((this.startsInMs - (now - this.stateAtMs)) / 1000));
    } else if (this.phase === "countdown" && run) {
      countdownS = Math.max(0, Math.ceil((run.match.starts_at - now) / 1000));
    }
    let hud: FlowView["hud"] = null;
    if (this.phase === "playing" && run) {
      const h = run.game.hud(now);
      const who = h.who !== undefined ? (run.names.get(h.who) ?? `#${h.who}`) : "";
      hud = {
        title: this.t.games[run.match.game].title,
        detail: this.t.hud[h.key]({ who, round: (h.round ?? 0) + 1, rounds: h.rounds ?? 0 }),
        secondsLeft: h.secondsLeft,
      };
    }
    return {
      phase: this.phase,
      game,
      gameTitle: game ? this.t.games[game].title : null,
      gameRules: game ? this.t.games[game].rules : null,
      lobbyNames: [...this.lobby],
      countdownS,
      hud,
      verdict: this.verdictView(now),
      accepting: this.accepting,
      acceptOutcome: this.sentence?.outcome ?? null,
      caps: [...this.caps],
      consentText: this.assignEnabled ? this.t.consentText : this.t.consentTextOpenOnly,
      error: this.error ?? (this.o.net.gameRejected ? this.t.needsNewerServer : null),
    };
  }

  private verdictView(now: number): FlowVerdictView | null {
    const run = this.run;
    const sen = this.sentence;
    // The staging of the match this flow played.
    if (this.phase === "verdict" && run && run.loser !== null) {
      const isSelf = run.loser === this.o.selfId;
      if (!isSelf && this.verdictClosed) return null;
      const t = now - run.verdictAtMs;
      const stage: VerdictStage = t >= DIM_MS + DRUM_MS ? "reveal" : t >= DIM_MS ? "drum" : "dim";
      const pending = !!sen && sen.match.id === run.match.id && !sen.answered;
      return {
        ...this.verdictLines(run.match, run.names, run.loser, now),
        isSelf,
        stage,
        dim: Math.min(1, Math.max(0, t / DIM_MS)),
        canAccept: isSelf && stage === "reveal" && pending && !this.accepting,
        canClose: !isSelf,
      };
    }
    // Otherwise only the loser's own verdict, until accepted, whatever the phase.
    if (!sen || sen.hidden || this.phase === "countdown" || this.phase === "playing") return null;
    return {
      ...this.verdictLines(sen.match, sen.names, this.o.selfId, now),
      isSelf: true,
      stage: "reveal",
      dim: 0,
      canAccept: !sen.answered && !this.accepting,
      canClose: true,
    };
  }

  private verdictLines(match: TribunalMatch, names: Map<number, string>, loser: number, now: number) {
    const ticket = match.ticket;
    const loserName = names.get(loser) ?? `#${loser}`;
    return {
      loserId: loser,
      loserName,
      headline: loser === this.o.selfId ? this.t.sentencedSelf : this.t.sentenced(loserName),
      ticketLabel: !ticket ? this.t.acquittedAll : ticket.name === null ? this.t.classified(ticket.id) : `#${ticket.id} — ${ticket.name}`,
      overdue: ticket && ticket.ttr !== null ? this.t.overdueBy(Math.max(0, now - ticket.ttr * 1000)) : "",
    };
  }

  /** Opens (or ends) the loser's pending accept from GLPI's state. */
  private syncSentence(s: TribunalState, m: TribunalMatch | null): void {
    const sen = this.sentence;
    if (sen && !sen.answered && (!m || m.id !== sen.match.id || s.accepted)) this.sentence = null;
    if (this.sentence || !m || s.verdict?.loser !== this.o.selfId || s.accepted || this.answered.has(m.id)) return;
    this.sentence = { match: m, names: new Map(m.players.map((p) => [p.id, p.name])), hidden: false, answered: false, outcome: null };
  }

  private start(m: TribunalMatch): void {
    this.seen.add(m.id);
    const players = m.players.map((p) => p.id).sort((a, b) => a - b);
    const game = createGame(m.game, {
      matchId: m.id,
      players,
      selfId: this.o.selfId,
      seed: m.seed,
      startsAtMs: m.starts_at,
      ...(m.game === "chairs" ? { chairs: chairPositions(players.length - 1) } : {}),
    });
    this.run = {
      match: m,
      players,
      names: new Map(m.players.map((p) => [p.id, p.name])),
      game,
      verdictPosted: false,
      verdictInFlight: false,
      verdictRetryAtMs: Number.NEGATIVE_INFINITY,
      loser: null,
      verdictAtMs: 0,
      celebrated: false,
    };
    this.verdictClosed = false;
    this.phase = "countdown";
    this.syncPolling();
  }

  private maybePostVerdict(run: Running, nowMs: number): void {
    const loser = run.game.outcome();
    if (loser === null || run.verdictPosted || run.verdictInFlight || nowMs < run.verdictRetryAtMs) return;
    // Without game frames (a server older than this client) the game ran alone here: its
    // outcome is not the match's. Another player's client may still referee.
    if (this.o.net.gameRejected) return;
    const present = this.o.net.presentUserIds();
    if (currentReferee(run.players, present) !== this.o.selfId) return;
    const absent = run.players.filter((p) => !present.includes(p));
    run.verdictInFlight = true;
    this.o.tribunal.verdict(run.match.id, loser, absent).then(
      () => {
        run.verdictInFlight = false;
        run.verdictPosted = true;
      },
      () => {
        run.verdictInFlight = false;
        run.verdictRetryAtMs = this.o.now() + VERDICT_RETRY_MS;
      },
    );
  }

  /** Ends the match without a verdict (vanished, no referee): back to the Tribunal. */
  private abort(): void {
    const wasAway = this.phase === "playing" || this.phase === "verdict";
    if (wasAway) this.o.teleport(this.home.x, this.home.z, this.home.yaw);
    this.run = null;
    this.phase = this.inRoom || wasAway ? "done" : "outside";
    this.syncPolling();
  }

  private syncPolling(): void {
    this.o.tribunal.setInside(this.inRoom || this.phase === "lobby" || this.phase === "countdown" || this.phase === "playing" || this.phase === "verdict");
    this.o.tribunal.setLobby(this.phase === "lobby");
  }
}
