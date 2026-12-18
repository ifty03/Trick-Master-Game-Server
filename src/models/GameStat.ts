import mongoose, { Schema } from "mongoose";

/**
 * One row per game, for simple analytics: did it finish, why did it end,
 * how long did it take, and how often did the autopilot have to play for
 * someone who was away. No scores, names or chat: just the shape of the game.
 */
const gameStatSchema = new Schema(
  {
    roomId: { type: String, required: true, unique: true },
    startedAt: { type: Date, required: true },
    finishedAt: { type: Date, default: null },
    /** "completed", "ended_by_host", "not_enough_players", "abandoned"; null while running. */
    endReason: { type: String, default: null },
    humans: { type: Number, required: true },
    bots: { type: Number, default: 0 },
    practice: { type: Boolean, default: false },
    challengeMode: { type: Boolean, default: false },
    roastMode: { type: Boolean, default: false },
    cardsPerPlayer: { type: Number, required: true },
    roundsPlanned: { type: Number, required: true },
    roundsPlayed: { type: Number, default: 0 },
    /** Bids and cards played from human seats (bots not counted). */
    moves: { type: Number, default: 0 },
    /** Of those, made by the autopilot for a human who was away or out of time. */
    autoMoves: { type: Number, default: 0 },
  },
  { timestamps: false },
);
gameStatSchema.index({ startedAt: -1 });

export const GameStat = mongoose.model("GameStat", gameStatSchema);
