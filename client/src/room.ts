/** `Ticket:42` → `{ itemtype: "Ticket", id: "42" }`; no `:`, no id. */
export function roomParts(room: string): { itemtype: string; id: string } {
  const i = room.indexOf(":");
  return i < 0 ? { itemtype: room, id: "" } : { itemtype: room.slice(0, i), id: room.slice(i + 1) };
}

/** `Ticket:42` → `Ticket`. */
export function itemtypeOf(room: string): string {
  return roomParts(room).itemtype;
}
