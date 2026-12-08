import { PORT_HEARTBEAT_MS, SharedHub } from "./shared-hub.ts";

/**
 * SharedWorker entry point built into `plugin/public/realtime-worker.js`.
 * Keeps one upstream WebSocket per browser profile across all open GLPI tabs.
 */

interface SharedWorkerPort {
  onmessage: ((ev: MessageEvent<unknown>) => void) | null;
  onmessageerror: (() => void) | null;
  postMessage(msg: unknown): void;
  start(): void;
}

interface SharedWorkerScope {
  onconnect: ((ev: MessageEvent<unknown> & { ports: ReadonlyArray<SharedWorkerPort> }) => void) | null;
}

const hub = new SharedHub((url) => new WebSocket(url) as unknown as import("./shared-hub.ts").UpstreamSocket);

const hb = setInterval(() => hub.heartbeatPorts(), PORT_HEARTBEAT_MS);
(hb as { unref?: () => void }).unref?.();

const scope = globalThis as unknown as SharedWorkerScope;
scope.onconnect = (ev) => {
  const port = ev.ports[0];
  if (!port) return;
  const id = hub.attach(port);
  port.onmessage = (e) => hub.fromPort(id, e.data);
  port.onmessageerror = () => hub.detach(id);
  port.start();
};
