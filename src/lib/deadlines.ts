// How long the table waits for each kind of player before the server acts for
// them. Deadlines are stored on the GameState document (turnDeadline) and a
// sweeper loop acts on expired ones, so they survive server restarts.

import type { GamePhase } from "./gameLogic.js";
import { CHALLENGE_WINDOW_MS } from "./engine.js";

export type PlayerStatus = "online" | "away" | "autopilot" | "left";

export const TURN_MS = {
  /** Connected player thinking about their move. */
  online: 60_000,
  /** Lost connection: short grace period before the autopilot takes over. */
  away: 15_000,
  /** Bot-controlled seat: a short pause so the move is visible to everyone. */
  bot: 1_200,
} as const;

/** Round results screen: auto-advance if not everyone taps Ready. */
export const SCORING_MS = 15_000;

/** Host away this long → host role passes to the next online player. */
export const HOST_HANDOVER_MS = 20_000;

/** Nobody online for this long → end the game and save the scores. */
export const ABANDON_MS = 5 * 60_000;

/**
 * No move at all for this long → the game is over, whoever is online. Turns have
 * deadlines, so a live game never goes this long; this catches games left behind
 * while the server was asleep or restarting. Such games are never offered to resume.
 */
export const STALE_GAME_MS = 30 * 60_000;

/** True when a game's state hasn't changed for STALE_GAME_MS. */
export function isStale(updatedAt: Date | undefined | null, now = Date.now()): boolean {
  return !updatedAt || now - new Date(updatedAt).getTime() >= STALE_GAME_MS;
}

export function isBot(status: PlayerStatus | undefined): boolean {
  return status === "autopilot" || status === "left";
}

export function turnWindowMs(phase: GamePhase, actorStatus: PlayerStatus | undefined): number | null {
  if (phase === "finished") return null;
  if (phase === "scoring") return SCORING_MS;
  if (phase === "challenge") return CHALLENGE_WINDOW_MS;
  if (isBot(actorStatus)) return TURN_MS.bot;
  if (actorStatus === "away") return TURN_MS.away;
  return TURN_MS.online;
}

export function deadlineFor(
  phase: GamePhase,
  actorStatus: PlayerStatus | undefined,
  now: number = Date.now()
): Date | null {
  const ms = turnWindowMs(phase, actorStatus);
  return ms === null ? null : new Date(now + ms);
}
