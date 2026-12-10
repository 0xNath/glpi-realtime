import type { WorldLabels } from "./i18n.ts";
import type { FlowView } from "./tribunal-flow.ts";
import { sanitizeSameOriginUrl } from "./types.ts";

export interface StagingActions {
  consent(): void;
  dismiss(): void;
  accept(): void;
  close(): void;
}

const CONFETTI = 36;

type AudioCtor = typeof AudioContext;

/**
 * The Tribunal's DOM and sound: consent / lobby / countdown / closed panels, the game HUD,
 * the verdict overlay (scroll, accept button), confetti and a WebAudio drum roll. Renders
 * `TribunalFlow.view()`; every style lives in world.css (the hub page's CSP forbids inline
 * styles). Audio is best effort: a blocked or missing AudioContext stays silent.
 */
export class TribunalStaging {
  private readonly doc: Document;
  private readonly t: WorldLabels["tribunal"];
  private readonly actions: StagingActions;
  private readonly root: HTMLElement;
  private readonly panel: HTMLElement;
  private readonly hud: HTMLElement;
  private readonly shade: HTMLElement;
  private readonly verdict: HTMLElement;
  private readonly confetti: HTMLElement;
  private lastKey = "";
  private lastPhase = "";
  private lastStage = "";
  private audio: AudioContext | null = null;

  constructor(doc: Document, parent: HTMLElement, labels: WorldLabels, actions: StagingActions) {
    this.doc = doc;
    this.t = labels.tribunal;
    this.actions = actions;
    this.root = this.el("div", "glpi-rt-trib");
    this.shade = this.el("div", "glpi-rt-trib-shade");
    this.shade.setAttribute("aria-hidden", "true");
    this.panel = this.el("div", "glpi-rt-trib-panel");
    this.panel.setAttribute("role", "status");
    this.panel.setAttribute("aria-live", "polite");
    this.hud = this.el("div", "glpi-rt-trib-hud");
    this.hud.setAttribute("aria-live", "polite");
    this.verdict = this.el("div", "glpi-rt-trib-verdict");
    this.verdict.setAttribute("role", "dialog");
    this.verdict.setAttribute("aria-modal", "false");
    this.confetti = this.el("div", "glpi-rt-trib-confetti");
    this.confetti.setAttribute("aria-hidden", "true");
    for (let i = 0; i < CONFETTI; i++) this.confetti.append(this.el("span", `glpi-rt-trib-confetto is-c${i % 12}`));
    for (const n of [this.panel, this.hud, this.verdict, this.confetti]) n.hidden = true;
    this.root.append(this.shade, this.confetti, this.panel, this.hud, this.verdict);
    parent.append(this.root);
  }

  /** Creates the AudioContext inside a user gesture (consent click) so it may play later. */
  unlockAudio(): void {
    if (this.audio) return;
    const Ctor = (globalThis as { AudioContext?: AudioCtor; webkitAudioContext?: AudioCtor }).AudioContext ?? (globalThis as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
    if (!Ctor) return;
    try {
      this.audio = new Ctor();
    } catch {
      this.audio = null;
    }
  }

  update(v: FlowView): void {
    const stage = v.verdict?.stage ?? "";
    if (stage !== this.lastStage) {
      if (stage === "drum") this.drumRoll();
      if (stage === "reveal" && v.phase === "verdict") this.fanfare();
      this.lastStage = stage;
    }
    this.shade.classList.toggle("is-on", v.phase === "verdict");
    this.confetti.hidden = !(v.phase === "verdict" && stage === "reveal");

    const key = JSON.stringify([
      v.phase,
      v.gameTitle,
      v.lobbyNames,
      v.countdownS,
      v.hud,
      v.consentText,
      v.error,
      v.accepting,
      v.acceptOutcome,
      v.verdict && [v.verdict.stage, v.verdict.headline, v.verdict.ticketLabel, v.verdict.overdue, v.verdict.canAccept, v.verdict.canClose],
    ]);
    if (key === this.lastKey) return;
    this.lastKey = key;
    const phaseChanged = v.phase !== this.lastPhase;
    this.lastPhase = v.phase;
    this.renderPanel(v, phaseChanged);
    this.renderHud(v);
    this.renderVerdict(v);
  }

  dispose(): void {
    this.root.remove();
    if (this.audio) void this.audio.close().catch(() => undefined);
    this.audio = null;
  }

  private renderPanel(v: FlowView, phaseChanged: boolean): void {
    const p = this.panel;
    p.replaceChildren();
    p.className = `glpi-rt-trib-panel is-${v.phase}`;
    switch (v.phase) {
      case "consent": {
        const yes = this.button(this.t.consentButton, "glpi-rt-world-btn", () => {
          this.unlockAudio();
          this.actions.consent();
        });
        const no = this.button(this.t.consentDecline, "glpi-rt-world-btn is-secondary", () => this.actions.dismiss());
        const row = this.el("div", "glpi-rt-trib-actions");
        row.append(yes, no);
        p.append(this.el("div", "glpi-rt-trib-title", this.t.consentTitle), this.el("div", "glpi-rt-trib-text", v.consentText));
        if (v.error) p.append(this.el("div", "glpi-rt-trib-error", v.error));
        p.append(row);
        p.hidden = false;
        if (phaseChanged) yes.focus({ preventScroll: true });
        return;
      }
      case "lobby": {
        p.append(this.el("div", "glpi-rt-trib-title", this.t.lobbyTitle));
        p.append(this.el("div", "glpi-rt-trib-text", v.countdownS !== null ? this.t.lobbyStartsIn(v.countdownS) : this.t.lobbyWaiting));
        if (v.lobbyNames.length > 0) {
          const list = this.el("ul", "glpi-rt-trib-names");
          for (const n of v.lobbyNames) list.append(this.el("li", undefined, n));
          p.append(list);
        }
        p.append(this.el("div", "glpi-rt-trib-hint", this.t.lobbyWithdraw));
        if (v.error) p.append(this.el("div", "glpi-rt-trib-error", v.error));
        p.hidden = false;
        return;
      }
      case "countdown":
        p.append(this.el("div", "glpi-rt-trib-title", this.t.countdown(v.gameTitle ?? "", v.countdownS ?? 0)));
        if (v.gameRules) p.append(this.el("div", "glpi-rt-trib-text", v.gameRules));
        if (v.error) p.append(this.el("div", "glpi-rt-trib-error", v.error));
        p.hidden = false;
        return;
      case "closed":
        p.append(this.el("div", "glpi-rt-trib-title", this.t.consentTitle), this.el("div", "glpi-rt-trib-text", this.t.closed));
        p.hidden = false;
        return;
      case "done":
        if (v.verdict) {
          p.hidden = true;
          return;
        }
        p.append(this.el("div", "glpi-rt-trib-text", this.t.done));
        if (v.error) p.append(this.el("div", "glpi-rt-trib-error", v.error));
        p.hidden = false;
        return;
      case "outside":
      case "playing":
      case "verdict":
        p.hidden = true;
        return;
    }
  }

  private renderHud(v: FlowView): void {
    const h = this.hud;
    h.replaceChildren();
    if (!v.hud) {
      h.hidden = true;
      return;
    }
    const head = this.el("div", "glpi-rt-trib-hud-title", v.hud.title);
    if (v.hud.secondsLeft !== null) head.append(this.el("span", "glpi-rt-trib-hud-secs", ` ${v.hud.secondsLeft} s`));
    h.append(head, this.el("div", "glpi-rt-trib-hud-detail", v.hud.detail));
    if (v.gameRules) h.append(this.el("div", "glpi-rt-trib-hud-rules", v.gameRules));
    if (v.error) h.append(this.el("div", "glpi-rt-trib-error", v.error));
    h.hidden = false;
  }

  private renderVerdict(v: FlowView): void {
    const box = this.verdict;
    const d = v.verdict;
    const hadAccept = box.querySelector(".glpi-rt-trib-accept") !== null;
    box.replaceChildren();
    if (!d || d.stage === "dim") {
      box.hidden = true;
      return;
    }
    box.className = `glpi-rt-trib-verdict is-${d.stage}${d.isSelf ? " is-self" : ""}`;
    box.append(this.el("div", "glpi-rt-trib-headline", d.headline));
    if (d.stage === "reveal") {
      const scroll = this.el("div", "glpi-rt-trib-scroll");
      scroll.append(this.el("div", "glpi-rt-trib-ticket", d.ticketLabel));
      if (d.overdue) scroll.append(this.el("div", "glpi-rt-trib-overdue", d.overdue));
      box.append(scroll);
    }
    if (v.acceptOutcome) {
      box.append(this.el("div", v.acceptOutcome.ok ? "glpi-rt-trib-outcome" : "glpi-rt-trib-error", v.acceptOutcome.text));
      const url = sanitizeSameOriginUrl(v.acceptOutcome.openUrl);
      if (url) {
        const a = this.el("a", "glpi-rt-world-btn is-secondary", this.t.openTicket);
        a.href = url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        box.append(a);
      }
    }
    const row = this.el("div", "glpi-rt-trib-actions");
    if (v.accepting) row.append(this.el("span", "glpi-rt-trib-hint", this.t.accepting));
    let accept: HTMLButtonElement | null = null;
    if (d.canAccept) {
      accept = this.button(this.t.acceptButton, "glpi-rt-world-btn glpi-rt-trib-accept", () => this.actions.accept());
      row.append(accept);
    }
    if (d.canClose) row.append(this.button(this.t.closeVerdict, "glpi-rt-world-btn is-secondary", () => this.actions.close()));
    if (row.childElementCount > 0) box.append(row);
    box.hidden = false;
    if (accept) accept.focus({ preventScroll: true });
    else if (hadAccept) box.querySelector<HTMLElement>("button, a")?.focus({ preventScroll: true });
  }

  private drumRoll(): void {
    this.play((ctx, t0) => {
      // A snare-ish roll: a low triangle whose gain is chopped ~20 times a second.
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(92, t0);
      gain.gain.setValueAtTime(0, t0);
      const hits = 34;
      for (let i = 0; i < hits; i++) {
        const at = t0 + i * 0.05;
        const level = 0.05 + (0.2 * i) / hits;
        gain.gain.setValueAtTime(level, at);
        gain.gain.exponentialRampToValueAtTime(0.002, at + 0.045);
      }
      osc.connect(gain).connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + hits * 0.05 + 0.1);
    });
  }

  private fanfare(): void {
    this.play((ctx, t0) => {
      // Cymbal-free "ta-da": a short major chord.
      for (const [i, f] of [523.25, 659.25, 783.99].entries()) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "square";
        osc.frequency.setValueAtTime(f, t0);
        gain.gain.setValueAtTime(0, t0);
        gain.gain.linearRampToValueAtTime(0.05, t0 + 0.02 + i * 0.01);
        gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.9);
        osc.connect(gain).connect(ctx.destination);
        osc.start(t0);
        osc.stop(t0 + 1);
      }
    });
  }

  private play(fn: (ctx: AudioContext, t0: number) => void): void {
    this.unlockAudio();
    const ctx = this.audio;
    if (!ctx) return;
    try {
      if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
      fn(ctx, ctx.currentTime + 0.02);
    } catch {
      /* audio is decoration */
    }
  }

  private button(label: string, className: string, onClick: () => void): HTMLButtonElement {
    const b = this.el("button", className, label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  }

  private el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
    const n = this.doc.createElement(tag);
    if (className) n.className = className;
    if (text !== undefined) n.textContent = text;
    return n;
  }
}
