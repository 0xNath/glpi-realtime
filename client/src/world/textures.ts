import type { WorldEmote } from "../protocol.ts";
import type { TextureSpec, WorldAsset, WorldChange, WorldProblem, WorldProject, WorldStats, WorldTicket } from "./types.ts";

function makeCanvas(w: number, h: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D canvas unavailable");
  return { canvas, ctx };
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, maxWidth: number, lineHeight: number, maxLines: number): number {
  const words = text.split(/\s+/).filter(Boolean);
  let line = "";
  let drawn = 0;
  let cy = y;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) {
      drawn++;
      if (drawn >= maxLines) {
        let clipped = line;
        while (clipped.length > 1 && ctx.measureText(`${clipped}…`).width > maxWidth) {
          clipped = clipped.slice(0, -1);
        }
        ctx.fillText(`${clipped}…`, x, cy);
        return cy + lineHeight;
      }
      ctx.fillText(line, x, cy);
      cy += lineHeight;
      line = word;
    } else {
      line = test;
    }
  }
  if (line) {
    let finalLine = line;
    if (ctx.measureText(finalLine).width > maxWidth) {
      while (finalLine.length > 1 && ctx.measureText(`${finalLine}…`).width > maxWidth) {
        finalLine = finalLine.slice(0, -1);
      }
      finalLine += "…";
    }
    ctx.fillText(finalLine, x, cy);
    cy += lineHeight;
  }
  return cy;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawFloor(kind: "floor_hub" | "floor_dc" | "floor_warm"): HTMLCanvasElement {
  const { canvas, ctx } = makeCanvas(256, 256);
  if (kind === "floor_dc") {
    ctx.fillStyle = "#0b1322";
    ctx.fillRect(0, 0, 256, 256);
    // Raised floor perforated grid
    ctx.strokeStyle = "rgba(56, 189, 248, 0.22)";
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, 254, 254);
    ctx.strokeStyle = "rgba(56, 189, 248, 0.1)";
    ctx.beginPath();
    ctx.moveTo(128, 0);
    ctx.lineTo(128, 256);
    ctx.moveTo(0, 128);
    ctx.lineTo(256, 128);
    ctx.stroke();
    ctx.fillStyle = "rgba(148, 163, 184, 0.12)";
    for (let y = 20; y < 256; y += 24) {
      for (let x = 20; x < 256; x += 24) {
        ctx.fillRect(x, y, 6, 3);
      }
    }
    return canvas;
  }
  if (kind === "floor_warm") {
    ctx.fillStyle = "#19151c";
    ctx.fillRect(0, 0, 256, 256);
    ctx.strokeStyle = "rgba(251, 191, 36, 0.18)";
    ctx.lineWidth = 2;
    ctx.strokeRect(2, 2, 252, 252);
    ctx.fillStyle = "rgba(255, 255, 255, 0.025)";
    ctx.fillRect(8, 8, 116, 116);
    ctx.fillRect(132, 132, 116, 116);
    return canvas;
  }
  ctx.fillStyle = "#101829";
  ctx.fillRect(0, 0, 256, 256);
  ctx.fillStyle = "rgba(255, 255, 255, 0.025)";
  ctx.fillRect(4, 4, 120, 120);
  ctx.fillRect(132, 132, 120, 120);
  ctx.strokeStyle = "rgba(56, 189, 248, 0.18)";
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, 254, 254);
  ctx.fillStyle = "rgba(56, 189, 248, 0.25)";
  ctx.fillRect(125, 125, 6, 6);
  return canvas;
}

function drawWallPanel(): HTMLCanvasElement {
  const { canvas, ctx } = makeCanvas(256, 256);
  const grad = ctx.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, "#152034");
  grad.addColorStop(0.55, "#19263d");
  grad.addColorStop(1, "#0f1728");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);
  ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
  ctx.lineWidth = 2;
  ctx.strokeRect(3, 3, 250, 250);
  // Mid architectural datum groove
  ctx.fillStyle = "rgba(56, 189, 248, 0.14)";
  ctx.fillRect(0, 172, 256, 4);
  ctx.fillStyle = "rgba(255, 255, 255, 0.04)";
  ctx.fillRect(12, 16, 232, 144);
  return canvas;
}

function drawCeilingGrid(): HTMLCanvasElement {
  const { canvas, ctx } = makeCanvas(256, 256);
  ctx.fillStyle = "#0b111e";
  ctx.fillRect(0, 0, 256, 256);
  ctx.strokeStyle = "rgba(71, 85, 105, 0.4)";
  ctx.lineWidth = 3;
  ctx.strokeRect(2, 2, 252, 252);
  // Recessed linear LED troffer
  ctx.fillStyle = "rgba(186, 230, 253, 0.65)";
  roundRect(ctx, 48, 116, 160, 24, 6);
  ctx.fill();
  return canvas;
}

function drawTicketScreen(ticket: WorldTicket, accent: string): HTMLCanvasElement {
  const { canvas, ctx } = makeCanvas(512, 340);
  ctx.fillStyle = "#070d19";
  ctx.fillRect(0, 0, 512, 340);

  // Outer glowing bezel
  ctx.strokeStyle = accent;
  ctx.lineWidth = 8;
  ctx.strokeRect(6, 6, 500, 328);

  // Top header bar
  ctx.fillStyle = accent;
  ctx.fillRect(10, 10, 492, 62);
  ctx.fillStyle = "#040812";
  ctx.font = "bold 30px system-ui, -apple-system, sans-serif";
  ctx.fillText(ticket.id > 0 ? `TICKET #${ticket.id}` : "GLPI HELPDESK", 24, 52);

  // Priority badge on right
  const pLabel = (ticket.priority_label || `P${ticket.priority}`).toUpperCase();
  ctx.font = "bold 20px system-ui, -apple-system, sans-serif";
  const pw = ctx.measureText(pLabel).width + 26;
  ctx.fillStyle = "rgba(4, 8, 18, 0.78)";
  roundRect(ctx, 488 - pw, 22, pw, 36, 8);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.fillText(pLabel, 501 - pw, 47);

  // Ticket title
  ctx.fillStyle = "#f1f5f9";
  ctx.font = "600 28px system-ui, -apple-system, sans-serif";
  wrapText(ctx, ticket.name, 26, 122, 460, 38, 3);

  // Footer pills
  const statusText = ticket.status_label || (ticket.status ? `Status ${ticket.status}` : "Open");
  ctx.font = "600 20px system-ui, -apple-system, sans-serif";
  const sw = Math.min(240, ctx.measureText(statusText).width + 28);
  ctx.fillStyle = "rgba(56, 189, 248, 0.16)";
  roundRect(ctx, 26, 268, sw, 42, 8);
  ctx.fill();
  ctx.strokeStyle = "rgba(56, 189, 248, 0.45)";
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.fillStyle = "#bae6fd";
  ctx.fillText(statusText.slice(0, 22), 40, 296);

  if (ticket.unassigned) {
    ctx.fillStyle = "rgba(239, 68, 68, 0.24)";
    roundRect(ctx, 296, 268, 190, 42, 8);
    ctx.fill();
    ctx.strokeStyle = "#ef4444";
    ctx.stroke();
    ctx.fillStyle = "#fecaca";
    ctx.fillText("UNASSIGNED", 322, 296);
  } else {
    ctx.fillStyle = "#94a3b8";
    ctx.font = "500 18px ui-monospace, monospace";
    ctx.fillText("[E] OPEN IN GLPI", 318, 296);
  }
  return canvas;
}

function drawRack(asset: WorldAsset, accent: string, variant: number): HTMLCanvasElement {
  const { canvas, ctx } = makeCanvas(320, 640);
  ctx.fillStyle = "#090d16";
  ctx.fillRect(0, 0, 320, 640);
  // Frame rails
  ctx.strokeStyle = "#1e293b";
  ctx.lineWidth = 14;
  ctx.strokeRect(7, 7, 306, 626);

  // Top illuminated hostname LCD header
  ctx.fillStyle = "#0c1b2e";
  ctx.fillRect(20, 22, 280, 92);
  ctx.strokeStyle = accent;
  ctx.lineWidth = 3;
  ctx.strokeRect(20, 22, 280, 92);
  ctx.fillStyle = accent;
  ctx.font = "bold 17px ui-monospace, monospace";
  ctx.fillText(asset.itemtype.toUpperCase(), 32, 46);
  ctx.fillStyle = "#f8fafc";
  ctx.font = "bold 22px ui-monospace, monospace";
  wrapText(ctx, asset.name, 32, 74, 256, 24, 1);
  ctx.fillStyle = "#94a3b8";
  ctx.font = "15px ui-monospace, monospace";
  ctx.fillText(asset.serial ? `S/N ${asset.serial.slice(0, 22)}` : `#${asset.id}`, 32, 102);

  // 10 server U-blades with vents and glowing status LEDs
  for (let u = 0; u < 10; u++) {
    const y = 130 + u * 48;
    ctx.fillStyle = u % 2 === 0 ? "#111827" : "#151f31";
    ctx.fillRect(22, y, 276, 40);
    ctx.strokeStyle = "#243247";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(22, y, 276, 40);

    // Drive bay louver slots
    ctx.fillStyle = "#070b13";
    for (let s = 0; s < 5; s++) {
      ctx.fillRect(34 + s * 36, y + 10, 26, 20);
    }

    // Status LEDs (emerald / cyan / occasional amber activity)
    const seed = (variant * 13 + u * 7) % 11;
    ctx.fillStyle = "#10b981";
    ctx.fillRect(228, y + 14, 12, 12);
    ctx.fillStyle = seed === 0 ? "#f59e0b" : "#38bdf8";
    ctx.fillRect(248, y + 14, 12, 12);
    ctx.fillStyle = seed % 3 === 0 ? "#34d399" : "#1e293b";
    ctx.fillRect(268, y + 14, 12, 12);
  }
  return canvas;
}

function drawSwitch(asset: WorldAsset, accent: string, variant: number): HTMLCanvasElement {
  const { canvas, ctx } = makeCanvas(320, 520);
  ctx.fillStyle = "#0b1322";
  ctx.fillRect(0, 0, 320, 520);
  ctx.strokeStyle = accent;
  ctx.lineWidth = 6;
  ctx.strokeRect(6, 6, 308, 508);

  ctx.fillStyle = accent;
  ctx.font = "bold 18px ui-monospace, monospace";
  ctx.fillText("CORE NETWORK SWITCH", 24, 42);
  ctx.fillStyle = "#f8fafc";
  ctx.font = "bold 24px ui-monospace, monospace";
  wrapText(ctx, asset.name, 24, 78, 272, 28, 2);

  // Patch bay rows with RJ45 & SFP+ LEDs
  for (let row = 0; row < 4; row++) {
    const ry = 150 + row * 82;
    ctx.fillStyle = "#131f33";
    ctx.fillRect(22, ry, 276, 64);
    for (let p = 0; p < 8; p++) {
      const px = 34 + p * 32;
      ctx.fillStyle = "#060a12";
      ctx.fillRect(px, ry + 24, 22, 24);
      const active = (variant + row * 3 + p) % 3 !== 0;
      ctx.fillStyle = active ? (p >= 6 ? "#38bdf8" : "#22c55e") : "#334155";
      ctx.fillRect(px + 4, ry + 10, 14, 8);
    }
  }
  return canvas;
}

function drawPrinter(asset: WorldAsset, accent: string): HTMLCanvasElement {
  const { canvas, ctx } = makeCanvas(320, 320);
  ctx.fillStyle = "#1e293b";
  ctx.fillRect(0, 0, 320, 320);
  ctx.strokeStyle = accent;
  ctx.lineWidth = 6;
  ctx.strokeRect(6, 6, 308, 308);

  // Control LCD panel
  ctx.fillStyle = "#0f172a";
  roundRect(ctx, 24, 24, 272, 108, 10);
  ctx.fill();
  ctx.fillStyle = accent;
  ctx.font = "bold 18px ui-monospace, monospace";
  ctx.fillText("PRINTER · READY", 40, 54);
  ctx.fillStyle = "#f8fafc";
  ctx.font = "bold 22px system-ui, sans-serif";
  wrapText(ctx, asset.name, 40, 88, 240, 26, 2);

  // Paper trays
  ctx.fillStyle = "#334155";
  roundRect(ctx, 32, 158, 256, 56, 6);
  ctx.fill();
  roundRect(ctx, 32, 232, 256, 56, 6);
  ctx.fill();
  ctx.fillStyle = "#94a3b8";
  ctx.fillRect(128, 178, 64, 12);
  ctx.fillRect(128, 252, 64, 12);
  return canvas;
}

function drawWorkstation(asset: WorldAsset, accent: string): HTMLCanvasElement {
  const { canvas, ctx } = makeCanvas(320, 420);
  ctx.fillStyle = "#0c1425";
  ctx.fillRect(0, 0, 320, 420);
  ctx.strokeStyle = accent;
  ctx.lineWidth = 6;
  ctx.strokeRect(6, 6, 308, 408);
  ctx.fillStyle = accent;
  ctx.font = "bold 20px ui-monospace, monospace";
  ctx.fillText(asset.itemtype.toUpperCase(), 24, 48);
  ctx.fillStyle = "#f8fafc";
  ctx.font = "bold 26px system-ui, sans-serif";
  wrapText(ctx, asset.name, 24, 98, 272, 34, 3);
  if (asset.serial) {
    ctx.fillStyle = "#93c5fd";
    ctx.font = "18px ui-monospace, monospace";
    ctx.fillText(`S/N: ${asset.serial.slice(0, 22)}`, 24, 230);
  }
  if (asset.comment) {
    ctx.fillStyle = "#cbd5e1";
    ctx.font = "18px system-ui, sans-serif";
    wrapText(ctx, asset.comment, 24, 272, 272, 24, 3);
  }
  ctx.fillStyle = "#64748b";
  ctx.font = "16px ui-monospace, monospace";
  ctx.fillText("[E] OPEN ASSET", 24, 386);
  return canvas;
}

function drawWarItem(kind: "CHANGE" | "PROBLEM", item: WorldChange | WorldProblem, accent: string): HTMLCanvasElement {
  const { canvas, ctx } = makeCanvas(420, 320);
  ctx.fillStyle = kind === "CHANGE" ? "#100c20" : "#1c0a12";
  ctx.fillRect(0, 0, 420, 320);
  ctx.strokeStyle = accent;
  ctx.lineWidth = 8;
  ctx.strokeRect(6, 6, 408, 308);
  ctx.fillStyle = accent;
  ctx.fillRect(10, 10, 400, 56);
  ctx.fillStyle = "#080710";
  ctx.font = "bold 26px ui-monospace, monospace";
  ctx.fillText(`${kind} #${item.id}`, 24, 47);

  ctx.fillStyle = "#f8fafc";
  ctx.font = "600 26px system-ui, sans-serif";
  wrapText(ctx, item.name, 24, 112, 372, 36, 4);

  ctx.fillStyle = accent;
  ctx.font = "bold 19px ui-monospace, monospace";
  const sub = [item.priority_label || `PRIORITY ${item.priority}`, item.status_label || ""].filter(Boolean).join(" · ");
  ctx.fillText(sub.slice(0, 34), 24, 286);
  return canvas;
}

function drawProjectBoard(proj: WorldProject): HTMLCanvasElement {
  const { canvas, ctx } = makeCanvas(640, 380);
  ctx.fillStyle = "#07171a";
  ctx.fillRect(0, 0, 640, 380);
  ctx.strokeStyle = "#34d399";
  ctx.lineWidth = 8;
  ctx.strokeRect(6, 6, 628, 368);

  // Header
  ctx.fillStyle = "#0f2e32";
  ctx.fillRect(10, 10, 620, 76);
  ctx.fillStyle = "#34d399";
  ctx.font = "bold 20px ui-monospace, monospace";
  ctx.fillText(`PROJECT #${proj.id} · KANBAN`, 26, 38);
  ctx.fillStyle = "#f8fafc";
  ctx.font = "bold 28px system-ui, sans-serif";
  wrapText(ctx, proj.name, 26, 72, 470, 30, 1);

  // Percentage badge
  ctx.fillStyle = "#34d399";
  ctx.font = "bold 34px ui-monospace, monospace";
  ctx.fillText(`${proj.percent_done}%`, 525, 62);

  // 3 Kanban columns
  const cols = ["BACKLOG", "IN PROGRESS", "DONE"];
  const doneCards = Math.round((proj.percent_done / 100) * 4);
  cols.forEach((label, idx) => {
    const cx = 24 + idx * 202;
    ctx.fillStyle = "rgba(15, 46, 50, 0.7)";
    roundRect(ctx, cx, 102, 188, 198, 10);
    ctx.fill();
    ctx.fillStyle = idx === 2 ? "#34d399" : idx === 1 ? "#38bdf8" : "#94a3b8";
    ctx.font = "bold 16px ui-monospace, monospace";
    ctx.fillText(label, cx + 14, 128);

    const cardCount = idx === 2 ? Math.max(1, doneCards) : idx === 1 ? 2 : Math.max(1, 4 - doneCards);
    for (let c = 0; c < Math.min(3, cardCount); c++) {
      ctx.fillStyle = idx === 2 ? "rgba(52, 211, 153, 0.25)" : idx === 1 ? "rgba(56, 189, 248, 0.22)" : "rgba(148, 163, 184, 0.16)";
      roundRect(ctx, cx + 12, 142 + c * 48, 164, 38, 6);
      ctx.fill();
      ctx.fillStyle = "rgba(241, 245, 249, 0.65)";
      ctx.fillRect(cx + 22, 154 + c * 48, 108, 6);
      ctx.fillStyle = "rgba(148, 163, 184, 0.45)";
      ctx.fillRect(cx + 22, 166 + c * 48, 72, 5);
    }
  });

  // Progress bar
  ctx.fillStyle = "#122c30";
  roundRect(ctx, 24, 318, 592, 34, 10);
  ctx.fill();
  const fillW = Math.max(18, Math.round((592 * proj.percent_done) / 100));
  const pGrad = ctx.createLinearGradient(24, 0, 616, 0);
  pGrad.addColorStop(0, "#06b6d4");
  pGrad.addColorStop(1, "#34d399");
  ctx.fillStyle = pGrad;
  roundRect(ctx, 24, 318, fillW, 34, 10);
  ctx.fill();
  return canvas;
}

function drawKpiBillboard(stats: WorldStats): HTMLCanvasElement {
  const { canvas, ctx } = makeCanvas(1024, 384);
  const bg = ctx.createLinearGradient(0, 0, 1024, 384);
  bg.addColorStop(0, "#071022");
  bg.addColorStop(1, "#0b1a36");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 1024, 384);

  ctx.strokeStyle = "#38bdf8";
  ctx.lineWidth = 8;
  ctx.strokeRect(6, 6, 1012, 372);

  ctx.fillStyle = "#38bdf8";
  ctx.font = "bold 28px ui-monospace, monospace";
  ctx.fillText("GLPI TECH HUB · LIVE TELEMETRY", 36, 54);
  ctx.fillStyle = "#10b981";
  ctx.font = "bold 22px ui-monospace, monospace";
  ctx.fillText("● REALTIME ONLINE", 762, 54);

  const cards: { label: string; value: number; color: string }[] = [
    { label: "OPEN TICKETS", value: stats.open_tickets, color: "#38bdf8" },
    { label: "URGENT", value: stats.urgent_tickets, color: stats.urgent_tickets > 0 ? "#ef4444" : "#10b981" },
    { label: "UNASSIGNED", value: stats.unassigned_tickets, color: stats.unassigned_tickets > 0 ? "#f59e0b" : "#34d399" },
    { label: "ASSETS", value: stats.computers + stats.network + stats.printers, color: "#60a5fa" },
    { label: "CHANGES / PROB", value: stats.changes + stats.problems, color: "#a78bfa" },
    { label: "PROJECTS", value: stats.projects, color: "#34d399" },
  ];

  cards.forEach((card, i) => {
    const col = i % 3;
    const row = Math.floor(i / 3);
    const x = 36 + col * 324;
    const y = 84 + row * 142;
    ctx.fillStyle = "rgba(15, 29, 56, 0.85)";
    roundRect(ctx, x, y, 304, 122, 14);
    ctx.fill();
    ctx.strokeStyle = card.color;
    ctx.lineWidth = 3;
    ctx.stroke();

    ctx.fillStyle = "#94a3b8";
    ctx.font = "bold 19px ui-monospace, monospace";
    ctx.fillText(card.label, x + 20, y + 36);

    ctx.fillStyle = card.color;
    ctx.font = "bold 56px system-ui, sans-serif";
    ctx.fillText(String(card.value), x + 20, y + 100);
  });
  return canvas;
}

function drawSign(title: string, subtitle: string, accent: string): HTMLCanvasElement {
  const { canvas, ctx } = makeCanvas(768, 128);
  ctx.fillStyle = "#071021";
  ctx.fillRect(0, 0, 768, 128);
  ctx.strokeStyle = accent;
  ctx.lineWidth = 6;
  ctx.strokeRect(4, 4, 760, 120);
  ctx.fillStyle = accent;
  ctx.fillRect(14, 16, 12, 96);
  ctx.fillRect(742, 16, 12, 96);

  ctx.textAlign = "center";
  ctx.fillStyle = "#f8fafc";
  ctx.font = "bold 46px system-ui, sans-serif";
  ctx.fillText(title, 384, 62);
  ctx.fillStyle = accent;
  ctx.font = "bold 22px ui-monospace, monospace";
  ctx.fillText(subtitle, 384, 102);
  ctx.textAlign = "left";
  return canvas;
}

function drawPoster(title: string, body: string, accent: string): HTMLCanvasElement {
  const { canvas, ctx } = makeCanvas(640, 360);
  ctx.fillStyle = "#0c1324";
  ctx.fillRect(0, 0, 640, 360);
  ctx.strokeStyle = accent;
  ctx.lineWidth = 10;
  ctx.strokeRect(10, 10, 620, 340);

  ctx.fillStyle = accent;
  ctx.fillRect(22, 22, 596, 68);
  ctx.fillStyle = "#070b14";
  ctx.font = "bold 32px ui-monospace, monospace";
  ctx.textAlign = "center";
  ctx.fillText(title, 320, 68);

  ctx.textAlign = "left";
  ctx.fillStyle = "#f1f5f9";
  ctx.font = "bold 34px system-ui, sans-serif";
  wrapText(ctx, body, 46, 162, 548, 48, 3);

  ctx.fillStyle = "#64748b";
  ctx.font = "18px ui-monospace, monospace";
  ctx.fillText("GLPI REALTIME OPS · DEPT OF IT WISDOM", 46, 324);
  return canvas;
}

function drawHoloTable(stats: WorldStats): HTMLCanvasElement {
  const { canvas, ctx } = makeCanvas(512, 320);
  ctx.fillStyle = "#061126";
  ctx.fillRect(0, 0, 512, 320);
  ctx.strokeStyle = "rgba(56, 189, 248, 0.35)";
  ctx.lineWidth = 1.5;
  for (let x = 0; x <= 512; x += 32) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, 320);
    ctx.stroke();
  }
  for (let y = 0; y <= 320; y += 32) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(512, y);
    ctx.stroke();
  }
  // Concentric tactical radar rings
  ctx.strokeStyle = "#a78bfa";
  ctx.lineWidth = 3;
  for (const r of [42, 86, 128]) {
    ctx.beginPath();
    ctx.arc(256, 160, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.fillStyle = "#38bdf8";
  ctx.font = "bold 20px ui-monospace, monospace";
  ctx.fillText(`CHANGES: ${stats.changes}`, 22, 34);
  ctx.fillStyle = "#f87171";
  ctx.fillText(`PROBLEMS: ${stats.problems}`, 332, 34);
  return canvas;
}

/** Generates a procedural Canvas 2D surface for any scene texture spec. */
export function renderTextureSpec(spec: TextureSpec): HTMLCanvasElement {
  switch (spec.kind) {
    case "floor_hub":
    case "floor_dc":
    case "floor_warm":
      return drawFloor(spec.kind);
    case "wall_panel":
      return drawWallPanel();
    case "ceiling_grid":
      return drawCeilingGrid();
    case "ticket":
      return drawTicketScreen(spec.ticket!, spec.accent ?? "#38bdf8");
    case "rack":
      return drawRack(spec.asset!, spec.accent ?? "#38bdf8", spec.variant ?? 0);
    case "switch":
      return drawSwitch(spec.asset!, spec.accent ?? "#06b6d4", spec.variant ?? 0);
    case "printer":
      return drawPrinter(spec.asset!, spec.accent ?? "#fbbf24");
    case "workstation":
      return drawWorkstation(spec.asset!, spec.accent ?? "#60a5fa");
    case "change":
      return drawWarItem("CHANGE", spec.change!, spec.accent ?? "#a78bfa");
    case "problem":
      return drawWarItem("PROBLEM", spec.problem!, spec.accent ?? "#ef4444");
    case "project":
      return drawProjectBoard(spec.project!);
    case "kpi":
      return drawKpiBillboard(spec.stats!);
    case "sign":
      return drawSign(spec.title ?? "", spec.subtitle ?? "", spec.accent ?? "#38bdf8");
    case "poster":
      return drawPoster(spec.title ?? "", spec.subtitle ?? "", spec.accent ?? "#38bdf8");
    case "holo":
      return drawHoloTable(spec.stats!);
  }
}

const EMOTE_ICON: Record<WorldEmote, string> = {
  wave: "👋 WAVE",
  coffee: "☕ COFFEE",
  alert: "🚨 ALERT!",
  celebrate: "🎉 SOLVED!",
};

/** Draws a crisp floating nameplate + optional emote speech bubble for a live technician. */
export function renderPeerBadge(name: string, initials: string, color: string, fg: string, emote?: WorldEmote): HTMLCanvasElement {
  const { canvas, ctx } = makeCanvas(384, 144);
  ctx.clearRect(0, 0, 384, 144);

  if (emote) {
    ctx.fillStyle = "rgba(15, 23, 42, 0.94)";
    roundRect(ctx, 84, 6, 216, 48, 24);
    ctx.fill();
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 24px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(EMOTE_ICON[emote], 192, 38);
    ctx.textAlign = "left";
  }

  // Nameplate pill
  ctx.fillStyle = "rgba(10, 17, 32, 0.9)";
  roundRect(ctx, 20, 68, 344, 64, 32);
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 3;
  ctx.stroke();

  // Avatar initials circle
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(54, 100, 22, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = fg;
  ctx.font = "bold 20px system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.fillText(initials.slice(0, 2).toUpperCase(), 54, 107);

  ctx.textAlign = "left";
  ctx.fillStyle = "#f8fafc";
  ctx.font = "bold 24px system-ui, sans-serif";
  const clipped = name.length > 16 ? `${name.slice(0, 15)}…` : name;
  ctx.fillText(clipped, 88, 108);
  return canvas;
}
