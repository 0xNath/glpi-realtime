import type { WorldEmote } from "../protocol.ts";
import { createWorldRenderer, type CameraState, type RenderFx, type WorldRenderer } from "./engine.ts";
import { worldLabels } from "./i18n.ts";
import { resolveWorldAction } from "./input.ts";
import { buildWorldScene, EYE_HEIGHT, moveWithCollisions, pickInteractable, wingAt } from "./layout.ts";
import { RadarMinimap } from "./minimap.ts";
import { WorldNetwork, type WorldNetStatus } from "./network.ts";
import { TribunalStaging } from "./staging.ts";
import { TribunalClient } from "./tribunal.ts";
import { TribunalFlow } from "./tribunal-flow.ts";
import { parseWorldPayload, sanitizeSameOriginUrl, type Interactable, type WingId, type WorldPayload } from "./types.ts";

const WALK_SPEED = 5.2;
const SPRINT_MULT = 1.7;
const MOUSE_SENS = 0.0023;
const DRAG_SENS = 0.0042;
const MAX_PITCH = 1.18;
const WING_ORDER: readonly WingId[] = ["hub", "datacenter", "warroom", "projects", "break", "tribunal"];
const EMOTE_ORDER: readonly WorldEmote[] = ["wave", "coffee", "alert", "celebrate"];

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

class WorldApp {
  private readonly root: HTMLElement;
  private readonly apiUrl: string;
  private readonly wsPathAttr: string;
  private readonly backUrl: string;
  private readonly t: ReturnType<typeof worldLabels>;

  private renderer: WorldRenderer | null = null;
  private net: WorldNetwork | null = null;
  private tribunal: TribunalClient | null = null;
  private rafId: number | null = null;
  private cleanups: (() => void)[] = [];

  constructor(root: HTMLElement) {
    this.root = root;
    this.apiUrl = sanitizeSameOriginUrl(root.dataset.api) || "/plugins/realtime/ajax/world.php";
    this.wsPathAttr = root.dataset.wsPath || "";
    this.backUrl = sanitizeSameOriginUrl(root.dataset.backUrl) || "/front/central.php";
    const lang = root.dataset.lang || document.documentElement.lang || navigator.language || "en";
    this.t = worldLabels(lang);
  }

  async start(): Promise<void> {
    this.showLoading();
    const payload = await this.fetchPayload();
    if (!payload) return;
    this.mountWorld(payload);
  }

  private showLoading(): void {
    this.root.replaceChildren();
    const overlay = el(document, "div", "glpi-rt-world-loader");
    overlay.append(
      el(document, "div", "glpi-rt-world-spinner"),
      el(document, "div", "glpi-rt-world-loader-title", this.t.brand),
      el(document, "div", "glpi-rt-world-loader-sub", this.t.loading),
    );
    this.root.append(overlay);
  }

  private showError(): void {
    this.root.replaceChildren();
    const box = el(document, "div", "glpi-rt-world-loader");
    const retry = el(document, "button", "glpi-rt-world-btn", this.t.retry);
    retry.type = "button";
    retry.addEventListener("click", () => void this.start());
    const back = el(document, "a", "glpi-rt-world-btn is-secondary", this.t.back);
    back.href = this.backUrl;
    const actions = el(document, "div", "glpi-rt-world-loader-actions");
    actions.append(retry, back);
    box.append(el(document, "div", "glpi-rt-world-loader-title", this.t.brand), el(document, "div", "glpi-rt-world-loader-sub", this.t.loadError), actions);
    this.root.append(box);
  }

  private async fetchPayload(): Promise<WorldPayload | null> {
    try {
      const resp = await fetch(this.apiUrl, {
        credentials: "same-origin",
        headers: { "X-Requested-With": "XMLHttpRequest" },
      });
      if (!resp.ok) {
        this.showError();
        return null;
      }
      const raw: unknown = await resp.json();
      return parseWorldPayload(raw);
    } catch {
      this.showError();
      return null;
    }
  }

  private mountWorld(payload: WorldPayload): void {
    this.dispose();
    this.root.replaceChildren();

    const scene = buildWorldScene(payload);

    // Main viewport canvas
    const canvas = el(document, "canvas", "glpi-rt-world-canvas");
    canvas.tabIndex = 0;
    this.root.append(canvas);

    const renderer = createWorldRenderer(canvas, scene);
    this.renderer = renderer;

    // --- HUD Layout (100% textContent / safe DOM, zero innerHTML) ----------------------
    const hud = el(document, "div", "glpi-rt-world-hud");

    // Top-left bar: brand, wing indicator, live/solo status pill, back button
    const topLeft = el(document, "div", "glpi-rt-world-top-left");
    const brandRow = el(document, "div", "glpi-rt-world-brand-row");
    const brandBadge = el(document, "span", "glpi-rt-world-brand", this.t.brand);
    const wingPill = el(document, "span", "glpi-rt-world-wing-pill", this.t.wings.hub);
    const netPill = el(document, "span", "glpi-rt-world-net-pill is-connecting", this.t.connectingMode);
    const backLink = el(document, "a", "glpi-rt-world-back", `← ${this.t.back}`);
    backLink.href = this.backUrl;
    brandRow.append(brandBadge, wingPill, netPill, backLink);
    topLeft.append(brandRow);

    if (renderer.mode === "canvas2d") {
      topLeft.append(el(document, "div", "glpi-rt-world-mode-banner", this.t.fallback2d));
    }

    // Top-right: live radar minimap + wing quick-teleport pills
    const topRight = el(document, "div", "glpi-rt-world-top-right");
    const miniCanvas = el(document, "canvas", "glpi-rt-world-minimap");
    miniCanvas.width = 188;
    miniCanvas.height = 188;
    const minimap = new RadarMinimap(miniCanvas, scene);

    const teleportBar = el(document, "div", "glpi-rt-world-teleports");
    const wingButtons = new Map<WingId, HTMLButtonElement>();
    WING_ORDER.forEach((wing, idx) => {
      const btn = el(document, "button", "glpi-rt-world-tp-btn", `F${idx + 1} ${this.t.wingShort[wing]}`);
      btn.type = "button";
      btn.dataset.wing = wing;
      btn.addEventListener("click", () => teleportTo(wing));
      wingButtons.set(wing, btn);
      teleportBar.append(btn);
    });
    topRight.append(miniCanvas, teleportBar);

    // Center reticle
    const reticle = el(document, "div", "glpi-rt-world-reticle");
    reticle.setAttribute("aria-hidden", "true");

    // Non-blocking toast feed (emotes, peer joins, easter-egg coffee/printer quotes)
    const toast = el(document, "div", "glpi-rt-world-toast");
    toast.hidden = true;
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");

    // Bottom-center inspection card + emote dock
    const bottomCenter = el(document, "div", "glpi-rt-world-bottom-center");
    const targetCard = el(document, "div", "glpi-rt-world-card");
    targetCard.hidden = true;
    const cardBadge = el(document, "span", "glpi-rt-world-card-badge");
    const cardTitle = el(document, "div", "glpi-rt-world-card-title");
    const cardSub = el(document, "div", "glpi-rt-world-card-sub");
    const cardMeta = el(document, "div", "glpi-rt-world-card-meta");
    const cardAction = el(document, "button", "glpi-rt-world-card-action");
    cardAction.type = "button";
    const cardHead = el(document, "div", "glpi-rt-world-card-head");
    cardHead.append(cardBadge, cardAction);
    targetCard.append(cardHead, cardTitle, cardSub, cardMeta);

    const emoteBar = el(document, "div", "glpi-rt-world-emotes");
    EMOTE_ORDER.forEach((emote, i) => {
      const info = this.t.emotes[emote];
      const btn = el(document, "button", "glpi-rt-world-emote-btn", `${i + 1} ${info.icon} ${info.label}`);
      btn.type = "button";
      btn.addEventListener("click", () => triggerEmote(emote));
      emoteBar.append(btn);
    });

    const exploreHint = el(document, "div", "glpi-rt-world-hint", this.t.clickToExplore);
    bottomCenter.append(targetCard, emoteBar, exploreHint);

    // Bottom-left compact controls legend (toggleable with H)
    const controlsBox = el(document, "div", "glpi-rt-world-controls", this.t.controlsHint);

    hud.append(topLeft, topRight, reticle, toast, bottomCenter, controlsBox);
    this.root.append(hud);

    // --- Camera, Input, Interaction & Multiplayer State --------------------------------
    const spawn = scene.spawns.hub;
    const camera: CameraState = { x: spawn.x, y: spawn.y, z: spawn.z, yaw: spawn.yaw, pitch: -0.04 };
    let currentWing: WingId = "hub";
    // Assigned once the network exists; the room's enter/leave and E/Escape go through it.
    let flow: TribunalFlow | null = null;
    let targeted: Interactable | null = null;
    let quoteIdx = 0;
    let toastTimer: ReturnType<typeof setTimeout> | null = null;

    const showToast = (message: string) => {
      toast.textContent = message;
      toast.hidden = false;
      if (toastTimer !== null) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        toast.hidden = true;
        toastTimer = null;
      }, 3_400);
    };

    const setActiveWingUI = (wing: WingId) => {
      if (wing !== currentWing && wing === "tribunal") flow?.enterRoom();
      else if (wing !== currentWing && currentWing === "tribunal") flow?.leaveRoom();
      currentWing = wing;
      wingPill.textContent = this.t.wings[wing];
      wingPill.dataset.wing = wing;
      for (const [id, btn] of wingButtons.entries()) {
        btn.classList.toggle("is-active", id === wing);
      }
    };
    setActiveWingUI("hub");

    const teleportTo = (wing: WingId) => {
      const sp = scene.spawns[wing];
      camera.x = sp.x;
      camera.y = sp.y;
      camera.z = sp.z;
      camera.yaw = sp.yaw;
      camera.pitch = -0.04;
      setActiveWingUI(wing);
      net.sendMove(camera.x, camera.y, camera.z, camera.yaw, undefined, true);
    };

    const interactWith = (item: Interactable | null) => {
      if (!item) return;
      if (item.id === "tribunal-consent") {
        flow?.lectern();
        return;
      }
      if (item.url) {
        if (document.pointerLockElement === canvas) {
          document.exitPointerLock?.();
        }
        window.open(item.url, "_blank", "noopener,noreferrer");
        return;
      }
      if (item.easterEggQuotes && item.easterEggQuotes.length > 0) {
        const quote = item.easterEggQuotes[quoteIdx % item.easterEggQuotes.length]!;
        quoteIdx++;
        showToast(quote);
      }
    };

    cardAction.addEventListener("click", () => interactWith(targeted));

    // Multiplayer WebSocket (`World:0`, fail-open to solo)
    const wsPath = /^\/(?!\/)[A-Za-z0-9_/.-]*$/.test(this.wsPathAttr) ? this.wsPathAttr : payload.ws_path;
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    const updateNetPill = (status: WorldNetStatus, count: number) => {
      netPill.className = `glpi-rt-world-net-pill is-${status}`;
      if (status === "live") {
        netPill.textContent = `● ${this.t.liveMode(count)}`;
      } else if (status === "connecting") {
        netPill.textContent = this.t.connectingMode;
      } else {
        netPill.textContent = `○ ${this.t.soloMode}`;
      }
    };

    const net = new WorldNetwork({
      url: `${scheme}//${location.host}${wsPath}`,
      selfUserId: payload.user.id,
      onStatus: updateNetPill,
      onPeerJoin: (name) => showToast(this.t.peerJoined(name)),
      onGame: (ev) => flow?.onGame(ev),
    });
    this.net = net;
    net.connect();

    // SLA Tribunal: GLPI's state (polled), the match flow, its staging (tribunal-flow.ts)
    const tribunal = new TribunalClient({
      rootDoc: /^(.*)\/plugins\/realtime\/ajax\/world\.php$/.exec(this.apiUrl)?.[1] ?? "",
      onState: (s) => flow?.onState(s),
    });
    this.tribunal = tribunal;
    const placeAt = (x: number, z: number, yaw: number) => {
      camera.x = x;
      camera.y = EYE_HEIGHT;
      camera.z = z;
      camera.yaw = yaw;
      camera.pitch = -0.04;
      setActiveWingUI(wingAt(scene, x, z));
      net.sendMove(camera.x, camera.y, camera.z, camera.yaw, undefined, true);
    };
    const tribunalFlow = new TribunalFlow({
      selfId: payload.user.id,
      tribunal,
      net,
      teleport: placeAt,
      now: () => tribunal.serverNow(),
      labels: this.t,
      home: scene.spawns.tribunal,
      onCelebrate: () => triggerEmote("celebrate"),
    });
    flow = tribunalFlow;
    const releasePointer = () => {
      if (document.pointerLockElement === canvas) document.exitPointerLock?.();
    };
    const staging = new TribunalStaging(document, hud, this.t, {
      consent: () => void tribunalFlow.consent(),
      dismiss: () => tribunalFlow.dismiss(),
      close: () => {
        tribunalFlow.closeVerdict();
        canvas.focus({ preventScroll: true });
      },
      accept: () => {
        // Opened inside the click (a window opened after the request would be blocked as a
        // popup), pointed at the ticket once GLPI answers, closed when there is nothing to
        // open. Blocked anyway: the overlay also shows a link.
        let tab: Window | null = null;
        try {
          tab = window.open("", "_blank");
          if (tab) tab.opener = null;
        } catch {
          tab = null;
        }
        void tribunalFlow.acceptMission().then(() => {
          const url = sanitizeSameOriginUrl(tribunalFlow.view().acceptOutcome?.openUrl);
          if (!tab) return;
          if (url) tab.location.href = url;
          else tab.close();
        });
      },
    });
    tribunal.start();
    let releasedForMatch = false;

    const triggerEmote = (emote: WorldEmote) => {
      const info = this.t.emotes[emote];
      showToast(`${info.icon} ${this.t.youEmoted(info.label)}`);
      net.sendMove(camera.x, camera.y, camera.z, camera.yaw, emote, true);
    };

    // Keyboard state (AZERTY ZQSD + QWERTY WASD + Arrow keys)
    const pressed = new Set<string>();
    const onKeyDown = (e: KeyboardEvent) => {
      const code = e.code;
      const key = e.key.toLowerCase();
      pressed.add(code);
      pressed.add(`k:${key}`);

      if (code === "ArrowUp" || code === "ArrowDown" || code === "ArrowLeft" || code === "ArrowRight") {
        e.preventDefault();
      }
      if (code === "F1" || code === "F2" || code === "F3" || code === "F4" || code === "F5" || code === "F6") {
        e.preventDefault();
      }
      if (e.key === "Escape") {
        const v = tribunalFlow.view();
        if (v.phase === "consent") tribunalFlow.dismiss();
        else if (v.verdict?.canClose) {
          tribunalFlow.closeVerdict();
          canvas.focus({ preventScroll: true });
        }
      }
      const action = resolveWorldAction(e);
      if (!action) return;
      switch (action.type) {
        case "interact":
          if (tribunalFlow.action()) break;
          if (targeted) interactWith(targeted);
          break;
        case "emote":
          triggerEmote(action.emote);
          break;
        case "toggle_help":
          controlsBox.hidden = !controlsBox.hidden;
          break;
        case "teleport":
          teleportTo(action.wing);
          break;
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      pressed.delete(e.code);
      pressed.delete(`k:${e.key.toLowerCase()}`);
    };
    const onBlur = () => pressed.clear();

    // Pointer lock + drag-to-look fallback
    let dragging = false;
    let lastPtrX = 0;
    let lastPtrY = 0;

    const onCanvasClick = () => {
      if (document.pointerLockElement !== canvas && typeof canvas.requestPointerLock === "function") {
        try {
          const maybePromise: unknown = canvas.requestPointerLock();
          if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === "function") {
            void (maybePromise as Promise<unknown>).catch(() => undefined);
          }
        } catch {
          /* drag fallback remains active */
        }
      }
    };
    const onPointerLockChange = () => {
      const locked = document.pointerLockElement === canvas;
      exploreHint.textContent = locked ? this.t.pointerLocked : this.t.clickToExplore;
    };
    const onPointerDown = (e: PointerEvent) => {
      if (document.pointerLockElement === canvas) return;
      dragging = true;
      lastPtrX = e.clientX;
      lastPtrY = e.clientY;
    };
    const onPointerUp = () => {
      dragging = false;
    };
    const onMouseMove = (e: MouseEvent) => {
      if (document.pointerLockElement === canvas) {
        camera.yaw -= e.movementX * MOUSE_SENS;
        camera.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, camera.pitch - e.movementY * MOUSE_SENS));
      } else if (dragging) {
        const dx = e.clientX - lastPtrX;
        const dy = e.clientY - lastPtrY;
        lastPtrX = e.clientX;
        lastPtrY = e.clientY;
        camera.yaw -= dx * DRAG_SENS;
        camera.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, camera.pitch - dy * DRAG_SENS));
      }
    };

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.floor(this.root.clientWidth || window.innerWidth));
      const h = Math.max(1, Math.floor(this.root.clientHeight || window.innerHeight));
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      renderer.resize(canvas.width, canvas.height);
    };
    resize();

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    window.addEventListener("resize", resize);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("mousemove", onMouseMove);
    canvas.addEventListener("click", onCanvasClick);
    canvas.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("pointerlockchange", onPointerLockChange);

    this.cleanups.push(() => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("mousemove", onMouseMove);
      canvas.removeEventListener("click", onCanvasClick);
      canvas.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("pointerlockchange", onPointerLockChange);
      if (toastTimer !== null) clearTimeout(toastTimer);
      staging.dispose();
    });

    // Expose tiny read-only debug/teleport hook for visual verification & diagnostics
    const wnd = window as Window & {
      __glpiWorld?: {
        teleport: (w: WingId) => void;
        setLook: (yaw: number, pitch: number) => void;
        mode: "webgl2" | "canvas2d";
        wing: () => WingId;
      };
    };
    wnd.__glpiWorld = {
      teleport: teleportTo,
      setLook: (yaw: number, pitch: number) => {
        camera.yaw = yaw;
        camera.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, pitch));
      },
      mode: renderer.mode,
      wing: () => currentWing,
    };

    // Main animation loop
    let lastTs = performance.now();
    let prevTargetId: string | null = null;

    const frame = (nowTs: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (nowTs - lastTs) / 1000));
      lastTs = nowTs;

      // Movement input (AZERTY ZQSD + QWERTY WASD + Arrows)
      const fwd =
        (pressed.has("KeyW") || pressed.has("k:w") || pressed.has("k:z") || pressed.has("ArrowUp") ? 1 : 0) -
        (pressed.has("KeyS") || pressed.has("k:s") || pressed.has("ArrowDown") ? 1 : 0);
      const strafe =
        (pressed.has("KeyD") || pressed.has("k:d") || pressed.has("ArrowRight") ? 1 : 0) -
        (pressed.has("KeyA") || pressed.has("k:a") || pressed.has("k:q") || pressed.has("ArrowLeft") ? 1 : 0);

      if (fwd !== 0 || strafe !== 0) {
        const len = Math.hypot(fwd, strafe);
        const sprint = pressed.has("ShiftLeft") || pressed.has("ShiftRight") ? SPRINT_MULT : 1;
        const speed = (WALK_SPEED * sprint * dt) / len;
        const fx = -Math.sin(camera.yaw);
        const fz = -Math.cos(camera.yaw);
        const rx = Math.cos(camera.yaw);
        const rz = -Math.sin(camera.yaw);
        const next = moveWithCollisions(
          camera.x,
          camera.z,
          (fx * fwd + rx * strafe) * speed,
          (fz * fwd + rz * strafe) * speed,
          scene.colliders,
          scene.bounds,
        );
        camera.x = next.x;
        camera.z = next.z;
        camera.y = EYE_HEIGHT + Math.sin(nowTs * 0.011) * 0.032;
      } else {
        camera.y += (EYE_HEIGHT - camera.y) * Math.min(1, dt * 10);
      }

      const w = wingAt(scene, camera.x, camera.z);
      if (w !== currentWing) setActiveWingUI(w);

      net.sendMove(camera.x, camera.y, camera.z, camera.yaw);
      const peers = net.step(dt);

      // SLA Tribunal: advance the match, render its overlay, pick the 3D effects
      const nowMs = tribunal.serverNow();
      const positions = new Map<number, { x: number; z: number }>([[payload.user.id, { x: camera.x, z: camera.z }]]);
      for (const p of peers) positions.set(p.userId, { x: p.x, z: p.z });
      tribunalFlow.tick(nowMs, positions);
      const tv = tribunalFlow.view();
      staging.update(tv);
      // In an arena (`wingAt` says "hub"), the pill names the game instead.
      const pillText = tv.gameTitle ?? this.t.wings[currentWing];
      if (wingPill.textContent !== pillText) wingPill.textContent = pillText;
      const verdict = tv.phase === "verdict" ? tv.verdict : null;
      if (tv.phase === "consent" || verdict?.canAccept) {
        // The prompt and the accept button need the cursor; once per showing.
        if (!releasedForMatch) releasePointer();
        releasedForMatch = true;
      } else {
        releasedForMatch = false;
      }
      const loserPos = verdict && verdict.stage !== "dim" ? positions.get(verdict.loserId) : undefined;
      const fx: RenderFx = { caps: new Set(tv.caps), dim: verdict?.dim ?? 0, spotlight: loserPos ?? null };

      // Interactive ray picking
      targeted = pickInteractable([camera.x, camera.y, camera.z], camera.yaw, camera.pitch, scene.interactables);
      const nextTargetId = targeted?.id ?? null;
      if (nextTargetId !== prevTargetId) {
        prevTargetId = nextTargetId;
        reticle.classList.toggle("is-targeted", targeted !== null);
        if (targeted) {
          targetCard.hidden = false;
          targetCard.style.borderColor = targeted.accent;
          cardBadge.textContent = targeted.badge;
          cardBadge.style.backgroundColor = targeted.accent;
          cardTitle.textContent = targeted.title;
          cardSub.textContent = targeted.subtitle;
          cardMeta.textContent = targeted.meta;
          cardAction.textContent = targeted.url ? `[E] ${this.t.openInGlpi} ↗` : `[E] ${this.t.interactPrompt}`;
        } else {
          targetCard.hidden = true;
        }
      }

      renderer.render(camera, nowTs / 1000, peers, targeted, fx);
      minimap.render(camera, peers, targeted);

      this.rafId = requestAnimationFrame(frame);
    };

    this.rafId = requestAnimationFrame(frame);
  }

  dispose(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    for (const fn of this.cleanups) fn();
    this.cleanups = [];
    this.tribunal?.stop();
    this.tribunal = null;
    this.net?.dispose();
    this.net = null;
    this.renderer?.dispose();
    this.renderer = null;
  }
}

function bootWorld(): void {
  const root = document.getElementById("glpi-rt-world-root");
  if (!root) return;
  const app = new WorldApp(root);
  window.addEventListener("pagehide", () => app.dispose(), { once: true });
  void app.start();
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootWorld, { once: true });
  } else {
    bootWorld();
  }
}
