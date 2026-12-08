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

export function createWebSocketFactory(opts: TransportOptions): typeof WebSocket {
  const win = opts.win ?? (typeof window !== "undefined" ? window : undefined);
  const NativeWs = ((win as unknown as { WebSocket?: typeof WebSocket } | undefined)?.WebSocket ?? globalThis.WebSocket);
  const readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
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
    private readonly queued: string[] = [];
    private readyTimer: ReturnType<typeof setTimeout> | null = null;
    private readonly onPageHideBound: (ev: Event) => void;
    private readonly onPageShowBound: (ev: Event) => void;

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
          if (!this.ready && !this.closed) this.fallbackToDirect();
        };
        worker.port.onmessage = (ev) => this.handleWorkerMsg(ev.data);
        worker.port.start();
        win.addEventListener("pagehide", this.onPageHideBound);
        this.readyTimer = setTimeout(() => {
          if (!this.ready && !this.closed) this.fallbackToDirect();
        }, readyTimeoutMs);
        (this.readyTimer as { unref?: () => void }).unref?.();
      } catch {
        this.fallbackToDirect();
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
        this.direct.close(code);
        this.direct = null;
      }
      if (this.worker) {
        this.post({ type: "close", code });
        try {
          this.worker.port.close();
        } catch {
          /* ignore */
        }
        this.worker = null;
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
        // (e.g. strict worker network context or self-signed cert), fall back to direct WS.
        if (!sharedVerified) {
          this.readyTimer = setTimeout(() => {
            if (!sharedVerified && !this.closed) this.fallbackToDirect();
          }, readyTimeoutMs);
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
          this.fallbackToDirect();
          return;
        }
        this.closed = true;
        this.clearReadyTimer();
        win?.removeEventListener("pagehide", this.onPageHideBound);
        win?.removeEventListener("pageshow", this.onPageShowBound);
        try {
          this.worker?.port.close();
        } catch {
          /* ignore */
        }
        this.worker = null;
        this.onclose?.({ code: msg.code });
      }
    }

    private fallbackToDirect(): void {
      sharedDisabled = true;
      this.clearReadyTimer();
      win?.removeEventListener("pagehide", this.onPageHideBound);
      win?.removeEventListener("pageshow", this.onPageShowBound);
      if (this.worker) {
        try {
          this.worker.port.postMessage({ type: "close", code: 1001 } satisfies PortToWorker);
        } catch {
          /* ignore */
        }
        try {
          this.worker.port.close();
        } catch {
          /* ignore */
        }
        this.worker = null;
      }
      this.openDirect();
    }

    private openDirect(): void {
      opts.onTransport?.("direct");
      const ws = new NativeWs(this.url);
      this.direct = ws;
      ws.onmessage = (ev) => this.onmessage?.(ev);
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
        if (!this.ready && !this.closed) this.fallbackToDirect();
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
