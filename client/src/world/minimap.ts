import type { CameraState } from "./engine.ts";
import type { Interactable, PeerRenderState, WorldScene } from "./types.ts";

/**
 * Live top-right Radar Minimap rendered in Canvas 2D: shows all 6 wings,
 * interactive stations color-coded by type/priority, live peers, and player FOV cone.
 */
export class RadarMinimap {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly scene: WorldScene;

  constructor(canvas: HTMLCanvasElement, scene: WorldScene) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.scene = scene;
  }

  render(camera: CameraState, peers: readonly PeerRenderState[], highlighted: Interactable | null): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const w = this.canvas.width;
    const h = this.canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Subtle radar backdrop
    ctx.fillStyle = "rgba(7, 13, 27, 0.88)";
    ctx.fillRect(0, 0, w, h);

    // Map world bounds [-30..30] × [-35..34] into canvas with padding
    const pad = 12;
    const worldW = 60;
    const worldH = 69;
    const scale = Math.min((w - pad * 2) / worldW, (h - pad * 2) / worldH);
    const ox = w / 2;
    const oz = h / 2 + 0.5 * scale;

    const mx = (x: number) => ox + x * scale;
    const mz = (z: number) => oz + z * scale;

    // Wing rooms
    for (const room of this.scene.rooms) {
      const rx = mx(room.box.minX);
      const rz = mz(room.box.minZ);
      const rw = (room.box.maxX - room.box.minX) * scale;
      const rh = (room.box.maxZ - room.box.minZ) * scale;
      ctx.fillStyle = "rgba(18, 30, 54, 0.9)";
      ctx.fillRect(rx, rz, rw, rh);
      ctx.strokeStyle = room.color;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(rx, rz, rw, rh);

      ctx.fillStyle = "rgba(226, 232, 240, 0.55)";
      ctx.font = "bold 9px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.fillText(room.label, rx + rw / 2, rz + rh / 2 + 3);
    }
    ctx.textAlign = "left";

    // Interactive station dots
    for (const item of this.scene.interactables) {
      const ix = mx(item.center[0]);
      const iz = mz(item.center[2]);
      const isHi = highlighted?.id === item.id;
      ctx.fillStyle = item.accent;
      ctx.beginPath();
      ctx.arc(ix, iz, isHi ? 4 : 2.3, 0, Math.PI * 2);
      ctx.fill();
      if (isHi) {
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    }

    // Multiplayer peer avatars
    for (const p of peers) {
      const px = mx(p.x);
      const pz = mz(p.z);
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(px, pz, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // Player FOV radar cone + marker
    const cx = mx(camera.x);
    const cz = mz(camera.z);
    // Forward vector is (-sin(yaw), -cos(yaw)); canvas angle = atan2(-cos(yaw), -sin(yaw))
    const heading = Math.atan2(-Math.cos(camera.yaw), -Math.sin(camera.yaw));
    const halfFov = 0.52;
    ctx.fillStyle = "rgba(56, 189, 248, 0.28)";
    ctx.beginPath();
    ctx.moveTo(cx, cz);
    ctx.arc(cx, cz, 24, heading - halfFov, heading + halfFov);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = "#38bdf8";
    ctx.beginPath();
    ctx.arc(cx, cz, 3.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
}
