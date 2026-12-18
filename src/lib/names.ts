// Names other players see (usernames, table names): tidied, length-limited and
// checked against a short list of slurs and swear words, in English and Bangla.

import { Profile } from "../models/Profile.js";

export const USERNAME_MAX = 20;
export const ROOM_NAME_MAX = 30;

/** Trim, drop control characters, squeeze spaces and cut to `max` characters. */
export function cleanName(raw: unknown, max: number): string {
  if (typeof raw !== "string") return "";
  const s = raw
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return [...s].slice(0, max).join("").trim();
}

/** Make text safe to use inside a regular expression. */
export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Matched against the name with spaces, dots, dashes and underscores removed and
// common letter swaps undone, so "f.u.c.k" and "fuk_u" are caught too.
const BLOCKED = [
  // English
  "fuck", "fuk", "fck", "shit", "bitch", "cunt", "dick", "pussy", "whore", "slut", "nigger", "nigga", "faggot",
  "retard", "rape", "porn", "nazi", "hitler", "motherfucker", "asshole", "bastard",
  // Banglish
  "chod", "choda", "chudi", "chudir", "magi", "khanki", "khankir", "bal", "baal", "boga", "bokachoda", "harami",
  "shuorer", "shuyorer", "kuttarbaccha", "kuttarbacha", "gandu", "randi", "madarchod", "behenchod", "bhosdi",
  // বাংলা
  "চোদ", "চুদ", "মাগি", "মাগী", "খানকি", "বাল", "হারামি", "হারামজাদা", "শুয়োরের", "কুত্তার", "রেন্ডি", "গান্ডু",
];
// Short words that are only blocked as a whole word (so "Iqbal", "Bala", "Ashit" or "Nazia" stay fine).
// "shit" and "nazi" are whole-word only because of names like Ashit and Nazia.
const WHOLE_WORD_ONLY = new Set(["bal", "baal", "boga", "magi", "chod", "chudi", "dick", "rape", "shit", "nazi", "randi", "বাল"]);

function squash(s: string) {
  return s
    .toLowerCase()
    .replace(/[0@]/g, "o")
    .replace(/[1!|]/g, "i")
    .replace(/3/g, "e")
    .replace(/[4]/g, "a")
    .replace(/[5$]/g, "s")
    .replace(/7/g, "t")
    .replace(/[\s._\-*]+/g, "");
}

/** Does this name contain a blocked word? */
export function isOffensive(name: string): boolean {
  const whole = squash(name);
  const words = name.toLowerCase().split(/[^\p{L}\p{N}]+/u).map(squash).filter(Boolean);
  return BLOCKED.some((w) => (WHOLE_WORD_ONLY.has(w) ? words.includes(w) : whole.includes(w)));
}

/**
 * The name to show for a player at a table: their profile username when they
 * have one (so nobody can sit down under someone else's name), else the name
 * the app sent, tidied.
 */
export async function seatName(userId: string, sent: unknown): Promise<string> {
  const profile = await Profile.findOne({ clerkUserId: userId }).select("username").lean();
  const name = cleanName(profile?.username ?? sent, USERNAME_MAX);
  return name && !isOffensive(name) ? name : "Player";
}
