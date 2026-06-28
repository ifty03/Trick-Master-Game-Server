import { GameState } from "../models/GameState.js";
import { Room } from "../models/Room.js";
import { emitGameState, emitRoomUpdate } from "../socket/index.js";
import { mapGameState } from "./serialize.js";
import { saveGameHistory } from "../services/gameService.js";

const INACTIVITY_MS = 30 * 60 * 1000; // 30 minutes

const timeouts = new Map<string, ReturnType<typeof setTimeout>>();

export function resetGameTimeout(roomId: string) {
  const existing = timeouts.get(roomId);
  if (existing) clearTimeout(existing);

  const handle = setTimeout(() => autoEndGame(roomId), INACTIVITY_MS);
  timeouts.set(roomId, handle);
}

export function clearGameTimeout(roomId: string) {
  const existing = timeouts.get(roomId);
  if (existing) clearTimeout(existing);
  timeouts.delete(roomId);
}

async function autoEndGame(roomId: string) {
  timeouts.delete(roomId);
  try {
    const gs = await GameState.findOne({ roomId });
    if (!gs || gs.phase === "finished" || gs.phase === "scoring") return;

    const room = await Room.findById(roomId);
    if (!room || room.status !== "playing") return;

    gs.phase = "finished";
    await gs.save();

    room.status = "finished";
    await room.save();

    await saveGameHistory(roomId);

    const mapped = mapGameState(gs);
    emitGameState(roomId, mapped);
    emitRoomUpdate(roomId, { status: "finished", reason: "inactivity" });

    console.log(`[GameTimeout] Room ${roomId} auto-ended due to 30 min inactivity.`);
  } catch (err) {
    console.error(`[GameTimeout] Error auto-ending room ${roomId}:`, err);
  }
}
