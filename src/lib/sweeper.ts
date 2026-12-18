// One loop for the whole server instead of a timer per room. Deadlines live in
// the database, so a restart loses nothing: the loop simply picks them up again.

import { GameState } from "../models/GameState.js";
import { handleDeadline, maintain } from "../services/gameService.js";

const TICK_MS = 1000;
const MAINTAIN_EVERY = 5; // ticks

let handle: ReturnType<typeof setInterval> | null = null;
let busy = false;
let tick = 0;

export async function sweepOnce(now = new Date()) {
  const due = await GameState.find(
    { turnDeadline: { $ne: null, $lte: now }, phase: { $ne: "finished" } },
    { roomId: 1 }
  ).lean();
  await Promise.all(due.map((g) => handleDeadline(String(g.roomId))));
}

export async function maintainAll() {
  const live = await GameState.find({ phase: { $ne: "finished" } }, { roomId: 1 }).lean();
  await Promise.all(live.map((g) => maintain(String(g.roomId))));
}

export function startSweeper() {
  if (handle) return;
  handle = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await sweepOnce();
      if (++tick % MAINTAIN_EVERY === 0) await maintainAll();
    } catch (err) {
      console.error("[Sweeper] error:", err);
    } finally {
      busy = false;
    }
  }, TICK_MS);
}

export function stopSweeper() {
  if (handle) clearInterval(handle);
  handle = null;
}
