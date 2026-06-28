import { GameState } from "../models/GameState.js";
import { Room } from "../models/Room.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import {
  submitBid,
  playCard,
  shuffleAndDeal,
  continueToNextRound,
} from "../services/gameService.js";

// If the player whose turn it is does nothing for this long, the server acts
// for them so the rest of the table is never stuck waiting on an absent player.
const TURN_MS = 60 * 1000;

const timers = new Map<string, ReturnType<typeof setTimeout>>();

export function resetTurnTimeout(roomId: string) {
  clearTurnTimeout(roomId);
  timers.set(roomId, setTimeout(() => autoTurn(roomId), TURN_MS));
}

export function clearTurnTimeout(roomId: string) {
  const existing = timers.get(roomId);
  if (existing) clearTimeout(existing);
  timers.delete(roomId);
}

async function autoTurn(roomId: string) {
  timers.delete(roomId);
  try {
    const gs = await GameState.findOne({ roomId });
    if (!gs) return;
    const room = await Room.findById(roomId);
    if (!room || room.status !== "playing") return;

    const players = await RoomPlayer.find({ roomId }).sort({ seatOrder: 1 });

    if (gs.phase === "bidding") {
      const cur = players.find((p) => p.seatOrder === gs.currentTurnSeat);
      if (cur) await submitBid(roomId, cur.clerkUserId, 0);
    } else if (gs.phase === "playing") {
      const cur = players.find((p) => p.seatOrder === gs.currentTurnSeat);
      if (cur) {
        const hand = (gs.hands as Record<string, number[]>)[cur.clerkUserId] ?? [];
        if (hand.length) {
          await playCard(roomId, cur.clerkUserId, Math.min(...hand));
        }
      }
    } else if (gs.phase === "dealing") {
      const dealer = players.find((p) => p.seatOrder === gs.dealerSeat);
      if (dealer) await shuffleAndDeal(roomId, dealer.clerkUserId);
    } else if (gs.phase === "scoring") {
      // Host is idle on the scoring screen — advance so the table isn't stuck
      await continueToNextRound(roomId, room.creatorId);
    }
  } catch (err) {
    console.error(`[TurnTimeout] auto-turn error for ${roomId}:`, err);
  }
}
