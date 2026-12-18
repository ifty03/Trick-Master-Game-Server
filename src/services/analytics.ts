// Simple game analytics (see models/GameStat.ts). Recording never throws:
// a failed write must not break a game.
import { GameStat } from "../models/GameStat.js";
import { isBotId } from "../lib/bots.js";

// Move counts are kept in memory while a game runs and saved when it ends
// (a server restart in the middle loses that game's counts, nothing else).
const counts = new Map<string, { moves: number; autoMoves: number }>();

const quiet = (p: Promise<unknown>) => p.catch((e) => console.warn("[analytics]", e?.message ?? e));

export function recordStart(
  roomId: string,
  room: { cardsPerPlayer: number; totalRounds: number; practice?: boolean | null; challengeMode?: boolean | null; roastMode?: boolean | null },
  playerIds: string[],
) {
  counts.set(roomId, { moves: 0, autoMoves: 0 });
  const bots = playerIds.filter(isBotId).length;
  return quiet(
    GameStat.create({
      roomId,
      startedAt: new Date(),
      humans: playerIds.length - bots,
      bots,
      practice: !!room.practice,
      challengeMode: !!room.challengeMode,
      roastMode: !!room.roastMode,
      cardsPerPlayer: room.cardsPerPlayer,
      roundsPlanned: room.totalRounds,
    }),
  );
}

function countsFor(roomId: string) {
  let c = counts.get(roomId);
  if (!c) counts.set(roomId, (c = { moves: 0, autoMoves: 0 }));
  return c;
}

/** A human seat bid or played a card (by themselves or by the autopilot). */
export function countMove(roomId: string) {
  countsFor(roomId).moves++;
}

/** The autopilot made that move for a human who was away or out of time. */
export function countAutoMove(roomId: string) {
  countsFor(roomId).autoMoves++;
}

export function recordFinish(roomId: string, reason: string | undefined, roundsPlayed: number) {
  const c = counts.get(roomId);
  counts.delete(roomId);
  return quiet(
    GameStat.updateOne(
      { roomId, finishedAt: null },
      {
        $set: { finishedAt: new Date(), endReason: reason ?? "completed", roundsPlayed },
        ...(c ? { $inc: { moves: c.moves, autoMoves: c.autoMoves } } : {}),
      },
    ),
  );
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : null);

/** Totals for games started in the last `days` days. */
export async function summary(days = 7, now = new Date()) {
  const since = new Date(now.getTime() - days * 86_400_000);
  const games = await GameStat.find({ startedAt: { $gte: since } }).lean();
  const finished = games.filter((g) => g.finishedAt);
  const reasons: Record<string, number> = {};
  for (const g of finished) reasons[g.endReason ?? "completed"] = (reasons[g.endReason ?? "completed"] ?? 0) + 1;
  const completed = reasons.completed ?? 0;
  const minutes = finished
    .filter((g) => g.endReason === "completed")
    .map((g) => (new Date(g.finishedAt!).getTime() - new Date(g.startedAt).getTime()) / 60_000);
  const moves = finished.reduce((a, g) => a + (g.moves ?? 0), 0);
  const autoMoves = finished.reduce((a, g) => a + (g.autoMoves ?? 0), 0);
  const round1 = (n: number | null) => (n == null ? null : Math.round(n * 10) / 10);

  return {
    days,
    since: since.toISOString(),
    started: games.length,
    stillRunning: games.length - finished.length,
    practice: games.filter((g) => g.practice).length,
    endedBy: reasons,
    /** Of finished games, how many were played to the last round. */
    completedPercent: pct(completed, finished.length),
    /** Of finished games, how many ended early (host, not enough players, abandoned). */
    endedEarlyPercent: pct(finished.length - completed, finished.length),
    averageMinutes: round1(minutes.length ? minutes.reduce((a, b) => a + b, 0) / minutes.length : null),
    medianMinutes: round1(median(minutes)),
    averageHumans: round1(games.length ? games.reduce((a, g) => a + g.humans, 0) / games.length : null),
    /** Share of bids and cards the autopilot played for absent humans: high means stalls or drop-outs. */
    autopilotPercent: pct(autoMoves, moves),
    challengeTables: games.filter((g) => g.challengeMode).length,
    roastTables: games.filter((g) => g.roastMode).length,
  };
}
