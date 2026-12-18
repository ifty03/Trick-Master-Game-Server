// Roast moments: friendly, preset-only punishment for whoever missed their bid
// (after each round) or came last (after the game). Pure rules, no database.

export const ROAST_ACTIONS = ["slap", "punch", "chappal", "tomato", "egg"] as const;
export type RoastAction = (typeof ROAST_ACTIONS)[number];

/** Preset nicknames only (no free text). The app holds the display labels. */
export const NICKNAME_IDS = [
  "daak_raja",
  "bid_master_0",
  "golpo_shomrat",
  "taash_hero",
  "murgi_master",
  "bhitu_bhai",
  "kopal_kharap",
  "shunno_shaheb",
  "pocha_taash",
  "chappal_champion",
  "lal_batti",
  "fake_ostad",
] as const;
export type NicknameId = (typeof NICKNAME_IDS)[number];

/** The round results screen stays up longer when there is someone to roast. */
export const ROAST_SCORING_MS = 25_000;

/** Hits a player can send per second (short bursts up to the same number). */
export const HITS_PER_SECOND = 8;

export function isRoastAction(v: unknown): v is RoastAction {
  return typeof v === "string" && (ROAST_ACTIONS as readonly string[]).includes(v);
}

export function isNicknameId(v: unknown): v is NicknameId {
  return typeof v === "string" && (NICKNAME_IDS as readonly string[]).includes(v);
}

/** Players who bid and collected fewer points than they bid. */
export function missedBid(
  bids: Record<string, number | null | undefined>,
  collected: Record<string, number | undefined>
): string[] {
  return Object.entries(bids ?? {})
    .filter(([uid, bid]) => typeof bid === "number" && (collected?.[uid] ?? 0) < bid)
    .map(([uid]) => uid);
}

/**
 * Everyone tied on the lowest score. Nobody is "last" when all scores are
 * equal (nothing to roast) or there is only one player.
 */
export function lastPlace(scores: Record<string, number>): string[] {
  const entries = Object.entries(scores ?? {});
  if (entries.length < 2) return [];
  const low = Math.min(...entries.map(([, s]) => s));
  const high = Math.max(...entries.map(([, s]) => s));
  if (low === high) return [];
  return entries.filter(([, s]) => s === low).map(([uid]) => uid);
}

/** Token bucket: `rate` actions per second, bursts up to `burst`. */
export class RateLimiter {
  private tokens: number;
  private last: number;
  constructor(
    private rate: number,
    private burst = rate,
    now = Date.now()
  ) {
    this.tokens = burst;
    this.last = now;
  }
  take(now = Date.now()): boolean {
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}
