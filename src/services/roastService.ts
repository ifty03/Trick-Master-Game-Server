// Roast moments: checks each slap/punch/nickname against the table's state,
// counts hits for the end-of-game stats and stores nicknames.
//
// Hits can arrive several times a second from every phone, so the facts needed
// to check them (who is at the table, who may be roasted) are cached briefly
// instead of read from the database each time.

import mongoose from "mongoose";
import { GameState } from "../models/GameState.js";
import { GameHistory } from "../models/GameHistory.js";
import { Room } from "../models/Room.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import { isNicknameId, isRoastAction, lastPlace, missedBid, type NicknameId, type RoastAction } from "../lib/roast.js";

const CACHE_MS = 1500;

interface Table {
  roastMode: boolean;
  players: Set<string>;
  /** Who may be roasted right now. */
  targets: Set<string>;
  /** The game is over and archived: counts go to its history record. */
  archived: boolean;
  expires: number;
}

const cache = new Map<string, Table>();

/** Forget cached facts for a room (its phase, players or roast setting changed). */
export function invalidateRoast(roomId: string) {
  cache.delete(roomId);
}

async function loadTable(roomId: string): Promise<Table | null> {
  if (!mongoose.isValidObjectId(roomId)) return null;
  const now = Date.now();
  const hit = cache.get(roomId);
  if (hit && hit.expires > now) return hit;

  let table: Table | null = null;
  const gs = await GameState.findOne({ roomId }).lean();
  if (gs) {
    const [room, docs] = await Promise.all([Room.findById(roomId).lean(), RoomPlayer.find({ roomId }).lean()]);
    const phase = gs.phase as string;
    const targets =
      phase === "scoring"
        ? missedBid(gs.bids as Record<string, number | null>, gs.tricksCollected as Record<string, number>)
        : phase === "finished"
          ? lastPlace(gs.scores as Record<string, number>)
          : [];
    table = {
      roastMode: !!room?.roastMode,
      players: new Set(docs.map((d) => d.clerkUserId)),
      targets: new Set(targets),
      archived: false,
      expires: now + CACHE_MS,
    };
  } else {
    const h = await GameHistory.findOne({ roomId }).lean();
    if (h) {
      const scores = Object.fromEntries(h.players.map((p) => [p.clerkUserId, p.finalScore]));
      table = {
        roastMode: !!h.roastMode,
        players: new Set(h.players.map((p) => p.clerkUserId)),
        targets: new Set(lastPlace(scores)),
        archived: true,
        expires: now + CACHE_MS,
      };
    }
  }
  if (table) cache.set(roomId, table);
  else cache.delete(roomId);
  return table;
}

export type RoastResult = { ok: true; archived: boolean } | { ok: false; reason: string };

async function check(roomId: string, fromId: string, targetId: string): Promise<RoastResult> {
  if (!fromId || !targetId) return { ok: false, reason: "Missing player" };
  if (fromId === targetId) return { ok: false, reason: "You can't roast yourself" };
  const t = await loadTable(roomId);
  if (!t) return { ok: false, reason: "Game not found" };
  if (!t.roastMode) return { ok: false, reason: "Roast mode is off" };
  if (!t.players.has(fromId) || !t.players.has(targetId)) return { ok: false, reason: "Not at this table" };
  if (!t.targets.has(targetId)) return { ok: false, reason: "Nothing to roast them for" };
  return { ok: true, archived: t.archived };
}

/** A slap, punch, chappal, tomato or egg. Counted for the end-of-game stats. */
export async function roastHit(roomId: string, fromId: string, targetId: string, type: unknown): Promise<RoastResult> {
  if (!isRoastAction(type)) return { ok: false, reason: "Unknown action" };
  const res = await check(roomId, fromId, targetId);
  if (!res.ok) return res;
  const inc = { $inc: { [`roastStats.${targetId}.${type as RoastAction}`]: 1 } };
  // Counting is best-effort: a lost count must never block the fun.
  const write = res.archived ? GameHistory.updateOne({ roomId }, inc) : GameState.updateOne({ roomId }, inc);
  write.catch((err) => console.error("[Roast] count failed:", err));
  return res;
}

/** Give a preset nickname. It shows on their name badge through the next round. */
export async function roastNickname(
  roomId: string,
  fromId: string,
  targetId: string,
  nickname: unknown
): Promise<RoastResult> {
  if (!isNicknameId(nickname)) return { ok: false, reason: "Unknown nickname" };
  const res = await check(roomId, fromId, targetId);
  if (!res.ok) return res;
  if (!res.archived) {
    await GameState.updateOne(
      { roomId },
      { $set: { [`nicknames.${targetId}`]: { id: nickname as NicknameId, by: fromId } } }
    );
  }
  return res;
}

/** The roasted player promises revenge (cosmetic). Only a current target may. */
export async function canSwearRevenge(roomId: string, userId: string): Promise<boolean> {
  const t = await loadTable(roomId);
  return !!t && t.roastMode && t.targets.has(userId);
}
