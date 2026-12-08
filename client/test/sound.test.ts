import assert from "node:assert/strict";
import { test } from "node:test";

import { Chime, setSoundDistinct, setSoundVolume, soundDistinct, soundVolume } from "../src/sound.ts";

// The bell's chime: no sound before a user gesture (browsers forbid it), then two tones,
// at most every 2 s; distinct tones and volume are per-browser preferences.

function fakeWindow(withAudio = true, initialState = "running") {
  const listeners = new Map<string, () => void>();
  const store = new Map<string, string>();
  const tones: number[] = [];
  const peaks: number[] = [];
  let resumed = 0;
  class AC {
    state = initialState;
    currentTime = 0;
    destination = {};
    resume() {
      resumed++;
      this.state = "running";
    }
    createOscillator() {
      return { type: "", frequency: { value: 0 }, connect: (g: any) => g, start() {}, stop() {} } as any;
    }
    createGain() {
      return {
        gain: {
          setValueAtTime() {},
          exponentialRampToValueAtTime(v: number) {
            if (v > 0.001) peaks.push(v);
          },
        },
        connect: () => ({}),
      } as any;
    }
  }
  const osc = AC.prototype.createOscillator;
  AC.prototype.createOscillator = function () {
    const o = osc.call(this);
    const start = o.start;
    o.start = () => (tones.push(o.frequency.value), start());
    return o;
  };
  const win = {
    ...(withAudio ? { AudioContext: AC } : {}),
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    },
    addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
  } as unknown as Window;
  return { win, gesture: (type = "click") => listeners.get(type)?.(), tones, peaks, resumed: () => resumed };
}

test("silent before a gesture, two tones after, at most every 2 s", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const { win, gesture, tones } = fakeWindow();
  const chime = new Chime(win);
  chime.play();
  assert.deepEqual(tones, [], "no gesture yet: no sound");
  gesture("keydown");
  chime.play();
  assert.deepEqual(tones, [880, 1320]);
  chime.play();
  assert.equal(tones.length, 2, "not twice within 2 s");
  t.mock.timers.tick(2_000);
  chime.play();
  assert.equal(tones.length, 4);
});

test("distinct tones for mention and urgent, falling back to default when disabled", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const { win, gesture, tones } = fakeWindow();
  assert.equal(soundDistinct(win), true, "enabled by default");
  const chime = new Chime(win);
  gesture();

  chime.play("mention");
  assert.deepEqual(tones, [784, 1046, 1568]);

  t.mock.timers.tick(2_000);
  tones.length = 0;
  chime.play("urgent");
  assert.deepEqual(tones, [1046, 880, 1046]);

  setSoundDistinct(false, win);
  assert.equal(soundDistinct(win), false);
  t.mock.timers.tick(2_000);
  tones.length = 0;
  chime.play("urgent");
  assert.deepEqual(tones, [880, 1320], "disabled: plays default tone");
});

test("volume helper clamps 10..100 and scales peak gain; force bypasses throttle and resumes", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const { win, tones, peaks, resumed } = fakeWindow(true, "suspended");
  assert.equal(soundVolume(win), 50, "default volume is 50");
  assert.equal(setSoundVolume(5, win), 10, "clamped to min 10");
  assert.equal(soundVolume(win), 10);
  assert.equal(setSoundVolume(150, win), 100, "clamped to max 100");
  assert.equal(soundVolume(win), 100);
  assert.equal(setSoundVolume(50, win), 50);

  const chime = new Chime(win);
  // force: true creates/resumes AudioContext and bypasses throttle.
  chime.play("default", { force: true, volume: 10 });
  assert.ok(resumed() >= 1);
  assert.deepEqual(tones, [880, 1320]);
  assert.ok(Math.abs(peaks[0] - 0.03) < 1e-6, "volume 10 -> peak 0.03");

  peaks.length = 0;
  chime.play("default", { force: true, volume: 100 });
  assert.equal(tones.length, 4, "force bypasses 2 s throttle");
  assert.ok(Math.abs(peaks[0] - 0.30) < 1e-6, "volume 100 -> peak 0.30");
});

test("no Web Audio: silent, nothing thrown", () => {
  const { win, gesture } = fakeWindow(false);
  const chime = new Chime(win);
  gesture();
  chime.play();
  const broken = { AudioContext: function () { throw new Error("blocked"); }, addEventListener: (_: string, fn: () => void) => fn() } as unknown as Window;
  new Chime(broken).play();
});

test("Pass 3: Chime recovers after non-activating keydown (suspended) and later OS audio suspension", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const registered: Array<{ type: string; fn: () => void; opts: AddEventListenerOptions | undefined }> = [];
  let allowResume = false;
  let ctxState = "suspended";
  let resumeCalls = 0;
  class SuspendedAC {
    get state() {
      return ctxState;
    }
    currentTime = 0;
    destination = {};
    resume() {
      resumeCalls++;
      if (allowResume) {
        ctxState = "running";
        return Promise.resolve();
      }
      return Promise.reject(new Error("no user activation"));
    }
    createOscillator() {
      return { type: "", frequency: { value: 0 }, connect: (g: any) => g, start() {}, stop() {} } as any;
    }
    createGain() {
      return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: () => ({}) } as any;
    }
  }
  const win = {
    AudioContext: SuspendedAC,
    localStorage: { getItem: () => null, setItem() {} },
    addEventListener: (type: string, fn: () => void, opts?: AddEventListenerOptions) => {
      registered.push({ type, fn, opts });
    },
  } as unknown as Window;

  const fire = (type: string) => {
    for (let i = 0; i < registered.length; i++) {
      const r = registered[i]!;
      if (r.type !== type) continue;
      if (r.opts?.once) registered.splice(i--, 1);
      r.fn();
    }
  };

  const chime = new Chime(win);
  assert.ok(registered.some((r) => r.type === "pointerdown"), "listens to pointerdown too");
  assert.equal(registered.every((r) => !r.opts?.once), true, "listeners are NOT once: true");

  // Non-activating keydown (e.g. Alt/Shift/Escape): resume fails, AudioContext stays suspended.
  fire("keydown");
  assert.equal(chime.canPlay(), false);

  // Subsequent real keydown unlocks audio.
  allowResume = true;
  fire("keydown");
  assert.equal(chime.canPlay(), true, "recovers on next activating keydown");
  assert.equal(chime.play(), true);

  // Extra events while running must early-return without calling resume().
  const before = resumeCalls;
  fire("click");
  assert.equal(resumeCalls, before, "early-returns while running");

  // Later OS suspension recovers on next pointerdown.
  ctxState = "suspended";
  assert.equal(chime.canPlay(), false);
  fire("pointerdown");
  assert.equal(chime.canPlay(), true, "recovers from later OS audio suspension");
});
