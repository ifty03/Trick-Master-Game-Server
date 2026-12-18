// Practice games against bots. Bot seats are ordinary players whose status is
// "autopilot", so the same autopilot that covers away players plays them.

export const BOT_PREFIX = "bot:";
export const isBotId = (id: string | undefined | null) => !!id && id.startsWith(BOT_PREFIX);

export const BOT_NAMES = ["Robo Rafi", "Tash Bot", "Kolkata Kaka", "Dada Bot", "Chacha 3000"] as const;
export const MAX_BOTS = BOT_NAMES.length;

/** How likely a bot is to take a duel when challenged (else it chickens out). */
export const BOT_ACCEPT_CHANCE = 0.65;
/** How likely a bot is to challenge you in the challenge window. */
export const BOT_CHALLENGE_CHANCE = 0.35;
