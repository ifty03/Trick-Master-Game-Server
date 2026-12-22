// Practice games against bots. Bot seats are ordinary players whose status is
// "autopilot", so the server acts for them; botBrain.ts decides what they do.

export const BOT_PREFIX = "bot:";
export const isBotId = (id: string | undefined | null) => !!id && id.startsWith(BOT_PREFIX);

export const BOT_NAMES = ["Robo Rafi", "Tash Bot", "Kolkata Kaka", "Dada Bot", "Chacha 3000"] as const;
export const MAX_BOTS = BOT_NAMES.length;

/** How well practice bots play. Normal when nothing was chosen (older apps and games). */
export const BOT_LEVELS = ["easy", "normal", "hard"] as const;
export type BotLevel = (typeof BOT_LEVELS)[number];
export const botLevelOf = (v: unknown): BotLevel => (BOT_LEVELS.includes(v as BotLevel) ? (v as BotLevel) : "normal");

/** How often a bot acts on a challenge it thinks is a good bet (so it isn't a sure sign). */
export const BOT_CHALLENGE_CHANCE = 0.75;
