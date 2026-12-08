import { CLOSE_REVOKED } from "./protocol.ts";
import type { PortToWorker, WorkerToPort } from "./shared-hub.ts";

/**
 * WebSocket factory that multiplexes through `plugin/public/realtime-worker.js` when
 * `SharedWorker` is supported and permitted by CSP, falling back transparently to a
 * direct `WebSocket` otherwise (e.g., iOS Safari, strict `worker-src 'none'`, 404).
 */

export type TransportKind = "direct" | "shared-worker";

export interface TransportOptions {
  /** Same-origin URL of `realtime-worker.js` (e.g. `${rootDoc}/plugins/realtime/realtime-worker.js`). */
  workerUrl: string;
  win?: Window;
  /**
   * User/interface/profile scope (`u{uid}:{iface}:p{profile}`) isolating SharedWorker
   * instances across GLPI profiles and accounts. Passing explicit `null` fails closed
   * to a direct per-tab WebSocket so unscoped pages never share a worker.
   */
  scope?: string | null;
  /** Time (ms) to wait for the SharedWorker to send `ready` before falling back to direct WS. */
  readyTimeoutMs?: number;
  /** Time (ms) to wait for the SharedWorker's first server message after `ready` before trying direct WS. */
  handshakeTimeoutMs?: number;
  /** Called whenever the active transport is determined (or switches to direct fallback). */
  onTransport?: (kind: TransportKind) => void;
}

interface SharedWorkerLike {
  readonly port: {
    postMessage(msg: unknown): void;
    start(): void;
    close(): void;
    onmessage: ((ev: { data: unknown }) => void) | null;
  };
  onerror: ((ev: unknown) => void) | null;
}

const DEFAULT_READY_TIMEOUT_MS = 1_500;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;

export function createWebSocketFactory(opts: TransportOptions): typeof WebSocket {
  const win = opts.win ?? (typeof window !== "undefined" ? window : undefined);
  const NativeWs = ((win as unknown as { WebSocket?: typeof WebSocket } | undefined)?.WebSocket ?? globalThis.WebSocket);
  const readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const handshakeTimeoutMs = opts.handshakeTimeoutMs ?? Math.max(readyTimeoutMs, DEFAULT_HANDSHAKE_TIMEOUT_MS);
  let sharedDisabled =
    !win
    || opts.scope === null
    || typeof (win as unknown as { SharedWorker?: unknown }).SharedWorker !== "function";
  let sharedVerified = false;
  if (sharedDisabled) opts.onTransport?.("direct");

  class MultiplexedWebSocket {
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: ((ev: { code: number }) => void) | null = null;

    private readonly url: string;
    private direct: WebSocket | null = null;
    private worker: SharedWorkerLike | null = null;
    private ready = false;
    private closed = false;
    /** True when this connection fell back to direct WS after a worker-side handshake failure. */
    private fallbackCandidate = false;
    private readonly queued: string[] = [];
    private readyTimer: ReturnType<typeof setTimeout> | null = null;
    private readonly onPageHideBound: (ev: Event) => void;
    private readonly onPageShowBound: (ev: Event) => void;

    get readyState(): number {
      if (this.closed) return 3;
      if (this.direct) {
        const rs = (this.direct as { readyState?: number }).readyState;
        return typeof rs === "number" ? rs : 1;
      }
      return this.ready ? 1 : 0;
    }

    constructor(url: string) {
      this.url = url;
      this.onPageShowBound = (ev: Event) => {
        win?.removeEventListener("pageshow", this.onPageShowBound);
        if ((ev as PageTransitionEvent | undefined)?.persisted) {
          this.onclose?.({ code: 1001 });
        }
      };
      this.onPageHideBound = (ev: Event) => {
        const wasWorker = this.worker !== null;
        const persisted = Boolean((ev as PageTransitionEvent | undefined)?.persisted);
        this.close(1001);
        if (wasWorker && persisted) {
          win?.addEventListener("pageshow", this.onPageShowBound);
        }
      };
      if (sharedDisabled || !win) {
        this.openDirect();
        return;
      }
      try {
        const SW = (win as unknown as { SharedWorker: new (u: string, o?: { name?: string }) => SharedWorkerLike }).SharedWorker;
        const workerName = opts.scope ? `glpi-realtime:${opts.scope}:${this.url}` : `glpi-realtime:${this.url}`;
        const worker = new SW(opts.workerUrl, { name: workerName });
        this.worker = worker;
        worker.onerror = () => {
          if (this.worker !== worker || this.closed) return;
          if (!this.ready) this.fallbackToDirect(true);
          else if (!sharedVerified) this.fallbackToDirect(false);
          else this.handleWorkerClose(1006);
        };
        worker.port.onmessage = (ev) => {
          if (this.worker !== worker || this.closed) return;
          this.handleWorkerMsg(ev.data);
        };
        worker.port.start();
        win.addEventListener("pagehide", this.onPageHideBound);
        this.readyTimer = setTimeout(() => {
          if (!this.ready && !this.closed) this.fallbackToDirect(true);
        }, readyTimeoutMs);
        (this.readyTimer as { unref?: () => void }).unref?.();
      } catch {
        this.fallbackToDirect(true);
      }
    }

    send(text: string): void {
      if (this.closed) return;
      if (this.direct) {
        this.direct.send(text);
        return;
      }
      if (!this.ready) {
        this.queued.push(text);
        return;
      }
      this.post({ type: "send", text });
    }

    close(code = 1000): void {
      if (this.closed) return;
      this.closed = true;
      this.clearReadyTimer();
      win?.removeEventListener("pagehide", this.onPageHideBound);
      win?.removeEventListener("pageshow", this.onPageShowBound);
      if (this.direct) {
        const direct = this.direct;
        this.direct = null;
        try {
          // WHATWG WebSocket.close only permits 1000 or 3000-4999.
          if (code === 1000 || (code >= 3000 && code <= 4999)) direct.close(code);
          else direct.close();
        } catch {
          /* ignore */
        }
      }
      if (this.worker) {
        this.detachWorker(code);
      }
    }

    private handleWorkerMsg(raw: unknown): void {
      if (this.closed || !raw || typeof raw !== "object") return;
      const msg = raw as Partial<WorkerToPort>;
      if (msg.type === "ready") {
        this.ready = true;
        this.clearReadyTimer();
        opts.onTransport?.("shared-worker");
        this.post({ type: "open", url: this.url });
        for (const text of this.queued.splice(0)) {
          this.post({ type: "send", text });
        }
        // If the SharedWorker's first WebSocket handshake hangs without delivering hello
        // (e.g. strict worker network context or self-signed cert), try direct WS without
        // permanently disabling SharedWorker unless direct WS proves it succeeds.
        if (!sharedVerified) {
          this.readyTimer = setTimeout(() => {
            if (!sharedVerified && !this.closed) this.fallbackToDirect(false);
          }, handshakeTimeoutMs);
          (this.readyTimer as { unref?: () => void }).unref?.();
        }
        return;
      }
      if (msg.type === "ping") {
        this.post({ type: "pong", ts: typeof msg.ts === "number" ? msg.ts : 0 });
        return;
      }
      if (msg.type === "message" && typeof msg.text === "string") {
        sharedVerified = true;
        this.clearReadyTimer();
        this.onmessage?.({ data: msg.text });
        return;
      }
      if (msg.type === "close" && typeof msg.code === "number") {
        if (!sharedVerified && msg.code !== 1000 && msg.code !== CLOSE_REVOKED) {
          this.fallbackToDirect(false);
          return;
        }
        this.handleWorkerClose(msg.code);
      }
    }

    private detachWorker(closeCode?: number): void {
      const worker = this.worker;
      if (!worker) return;
      this.worker = null;
      worker.onerror = null;
      worker.port.onmessage = null;
      if (closeCode !== undefined) {
        try {
          worker.port.postMessage({ type: "close", code: closeCode } satisfies PortToWorker);
        } catch {
          /* ignore */
        }
      }
      try {
        worker.port.close();
      } catch {
        /* ignore */
      }
    }

    private handleWorkerClose(code: number): void {
      if (this.closed) return;
      this.closed = true;
      this.clearReadyTimer();
      win?.removeEventListener("pagehide", this.onPageHideBound);
      win?.removeEventListener("pageshow", this.onPageShowBound);
      this.detachWorker();
      this.onclose?.({ code });
    }

    private fallbackToDirect(permanent: boolean): void {
      if (permanent) sharedDisabled = true;
      else this.fallbackCandidate = true;
      this.clearReadyTimer();
      win?.removeEventListener("pagehide", this.onPageHideBound);
      win?.removeEventListener("pageshow", this.onPageShowBound);
      this.detachWorker(1001);
      this.openDirect();
    }

    private openDirect(): void {
      opts.onTransport?.("direct");
      let ws: WebSocket;
      try {
        ws = new NativeWs(this.url);
      } catch {
        if (!this.closed) {
          this.closed = true;
          this.clearReadyTimer();
          win?.removeEventListener("pagehide", this.onPageHideBound);
          win?.removeEventListener("pageshow", this.onPageShowBound);
          queueMicrotask(() => this.onclose?.({ code: 1006 }));
        }
        return;
      }
      this.direct = ws;
      ws.onmessage = (ev) => {
        if (this.fallbackCandidate) {
          // Direct WS succeeded where SharedWorker failed (e.g. worker cert/CSP): latch fallback.
          sharedDisabled = true;
          this.fallbackCandidate = false;
        }
        this.onmessage?.(ev);
      };
      ws.onclose = (ev) => this.onclose?.(ev);
      for (const text of this.queued.splice(0)) {
        try {
          ws.send(text);
        } catch {
          /* socket not open yet; RealtimeClient sends only after hello */
        }
      }
    }

    private post(msg: PortToWorker): void {
      try {
        this.worker?.port.postMessage(msg);
      } catch {
        if (!this.ready && !this.closed) this.fallbackToDirect(true);
      }
    }

    private clearReadyTimer(): void {
      if (this.readyTimer !== null) {
        clearTimeout(this.readyTimer);
        this.readyTimer = null;
      }
    }
  }

  return MultiplexedWebSocket as unknown as typeof WebSocket;
}
