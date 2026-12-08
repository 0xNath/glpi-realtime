export type SoundKind = "default" | "mention" | "urgent";

const VOLUME_KEY = "glpi-rt-sound-volume";
const DISTINCT_KEY = "glpi-rt-sound-distinct";
const DEFAULT_VOLUME = 50;

const TONES: Record<SoundKind, ReadonlyArray<readonly [number, number]>> = {
  default: [[880, 0], [1320, 0.12]],
  mention: [[784, 0], [1046, 0.09], [1568, 0.18]],
  urgent: [[1046, 0], [880, 0.10], [1046, 0.20]],
};

function clampVolume(pct: number): number {
  const n = Math.round(pct);
  if (!Number.isFinite(n)) return DEFAULT_VOLUME;
  return Math.min(100, Math.max(10, n));
}

/** Per-browser chime volume percentage (10..100, default 50). */
export function soundVolume(win: Window = window): number {
  try {
    const raw = win.localStorage?.getItem(VOLUME_KEY);
    if (raw === null || raw === undefined || raw === "") return DEFAULT_VOLUME;
    const n = Number(raw);
    return Number.isFinite(n) ? clampVolume(n) : DEFAULT_VOLUME;
  } catch {
    return DEFAULT_VOLUME;
  }
}

/** Saves per-browser chime volume percentage (clamped to 10..100). */
export function setSoundVolume(pct: number, win: Window = window): number {
  const v = clampVolume(pct);
  try {
    win.localStorage?.setItem(VOLUME_KEY, String(v));
  } catch {
    /* storage unavailable */
  }
  return v;
}

/** Whether distinct tones are enabled for mentions and urgent/SLA alerts (default true). */
export function soundDistinct(win: Window = window): boolean {
  try {
    return win.localStorage?.getItem(DISTINCT_KEY) !== "0";
  } catch {
    return true;
  }
}

/** Enables or disables distinct notification tones in this browser. */
export function setSoundDistinct(on: boolean, win: Window = window): void {
  try {
    win.localStorage?.setItem(DISTINCT_KEY, on ? "1" : "0");
  } catch {
    /* storage unavailable */
  }
}

/**
 * Short chime, synthesized (no audio file). Browsers only allow sound after a
 * user gesture on the page: the context is created on the first click or key press.
 */
export class Chime {
  private readonly win: Window;
  private ctx: AudioContext | null = null;
  private last = 0;

  constructor(win: Window = window) {
    this.win = win;
    const unlock = () => {
      if (this.ctx?.state === "running") return;
      this.ensureContext();
    };
    win.addEventListener("click", unlock, { capture: true });
    win.addEventListener("keydown", unlock, { capture: true });
    win.addEventListener("pointerdown", unlock, { capture: true });
  }

  private ensureContext(): void {
    try {
      const AC = this.win.AudioContext ?? this.win.webkitAudioContext;
      if (AC && !this.ctx) this.ctx = new AC();
      void Promise.resolve(this.ctx?.resume?.()).catch(() => {});
    } catch {
      /* no audio */
    }
  }

  /** True when the browser has unlocked audio playback in this tab (after a user gesture). */
  canPlay(): boolean {
    return Boolean(this.ctx && this.ctx.state === "running");
  }

  play(kind: SoundKind = "default", opts?: { force?: boolean; volume?: number }): boolean {
    const force = opts?.force === true;
    if (force) {
      if (!this.ctx) this.ensureContext();
      else {
        try {
          void Promise.resolve(this.ctx.resume?.()).catch(() => {});
        } catch {
          /* ignore */
        }
      }
    }
    const ctx = this.ctx;
    // At most one chime every 2 s, however many notifications arrive (unless forced).
    if (!ctx || (!force && ctx.state !== "running") || (!force && Date.now() - this.last < 2000)) return false;
    this.last = Date.now();
    const vol = opts?.volume !== undefined ? clampVolume(opts.volume) : soundVolume(this.win);
    const peak = Math.min(0.35, Math.max(0.03, (vol / 50) * 0.15));
    const effective: SoundKind = kind !== "default" && soundDistinct(this.win) ? kind : "default";
    const t0 = ctx.currentTime;
    for (const [freq, at] of TONES[effective]) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0 + at);
      gain.gain.exponentialRampToValueAtTime(peak, t0 + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + at + 0.35);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t0 + at);
      osc.stop(t0 + at + 0.4);
    }
    return true;
  }
}
