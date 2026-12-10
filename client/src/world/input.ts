import type { WorldEmote } from "../protocol.ts";
import type { WingId } from "./types.ts";

export type WorldKeyAction =
  | { type: "interact" }
  | { type: "emote"; emote: WorldEmote }
  | { type: "toggle_help" }
  | { type: "teleport"; wing: WingId };

const WING_BY_FKEY: Record<string, WingId> = {
  F1: "hub",
  F2: "datacenter",
  F3: "warroom",
  F4: "projects",
  F5: "break",
  F6: "tribunal",
};

/**
 * Resolves one-shot keyboard actions for the 3D Tech Hub.
 *
 * Supports French AZERTY top-row digits (`Digit1`–`Digit4` emit `&`, `é`, `"`, `'` without
 * Shift) as well as Numpad and plain digit keys, and ignores key-repeat events (`repeat: true`)
 * so holding `E` never opens multiple GLPI tabs or floods emotes.
 */
export function resolveWorldAction(ev: { code: string; key: string; repeat?: boolean }): WorldKeyAction | null {
  if (ev.repeat) return null;
  const code = ev.code || "";
  const key = (ev.key || "").toLowerCase();

  if (key === "e" || code === "KeyE") return { type: "interact" };
  if (code === "Digit1" || code === "Numpad1" || key === "1") return { type: "emote", emote: "wave" };
  if (code === "Digit2" || code === "Numpad2" || key === "2") return { type: "emote", emote: "coffee" };
  if (code === "Digit3" || code === "Numpad3" || key === "3") return { type: "emote", emote: "alert" };
  if (code === "Digit4" || code === "Numpad4" || key === "4") return { type: "emote", emote: "celebrate" };
  if (key === "h" || code === "KeyH") return { type: "toggle_help" };

  const wing = WING_BY_FKEY[code];
  if (wing) return { type: "teleport", wing };
  return null;
}
