// Quick emotes during play. Preset only, so nothing offensive can be sent.
export const EMOTE_IDS = ["fire", "laugh", "cry", "clown", "clap", "angry", "think", "pray"] as const;
export type EmoteId = (typeof EMOTE_IDS)[number];
export const isEmoteId = (v: unknown): v is EmoteId => typeof v === "string" && (EMOTE_IDS as readonly string[]).includes(v);
/** One emote a second per phone, with a burst of three. */
export const EMOTES_PER_SECOND = 1;
export const EMOTE_BURST = 3;
