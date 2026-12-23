import mongoose, { Schema } from "mongoose";

const gameStateSchema = new Schema(
  {
    roomId: { type: Schema.Types.ObjectId, ref: "Room", required: true, unique: true, index: true },
    currentRound: { type: Number, default: 1 },
    dealerSeat: { type: Number, default: 1 },
    currentTurnSeat: { type: Number, default: 1 },
    phase: {
      type: String,
      enum: ["dealing", "bidding", "challenge", "playing", "scoring", "finished"],
      default: "dealing",
    },
    hands: { type: Schema.Types.Mixed, default: {} },
    bids: { type: Schema.Types.Mixed, default: {} },
    bidsRevealed: { type: Boolean, default: false },
    tricksCollected: { type: Schema.Types.Mixed, default: {} },
    currentTrick: { type: [Schema.Types.Mixed], default: [] },
    // The trick just completed (see lib/engine.ts applyPlay).
    lastTrick: { type: [Schema.Types.Mixed], default: [] },
    scores: { type: Schema.Types.Mixed, default: {} },
    // When the server acts for whoever is due (see lib/deadlines.ts, lib/sweeper.ts).
    turnDeadline: { type: Date, default: null, index: true },
    // Players who tapped "Ready" on the round results screen.
    readyPlayers: { type: [String], default: [] },
    // Roast moments: preset nicknames given this round ({ [userId]: { id, by } }),
    // and hit counts per target and action ({ [userId]: { slap: 3, … } }).
    nicknames: { type: Schema.Types.Mixed, default: {} },
    // Challenge mode: this round's duels (see lib/engine.ts issueChallenge).
    challenges: { type: [Schema.Types.Mixed], default: [] },
    // What a challenge is worth. Null in games started under the old duel rule.
    challengeStake: { type: Number, default: null },
    lastChallenged: { type: Schema.Types.Mixed, default: {} },
    // The results of the round just finished (shown on the results screen).
    lastRoundResults: { type: [Schema.Types.Mixed], default: [] },
    // No default: an empty default filled in on load would be written back on
    // the next save and wipe counts added meanwhile by a direct $inc.
    roastStats: { type: Schema.Types.Mixed, default: undefined },
  },
  { timestamps: { createdAt: true, updatedAt: true }, optimisticConcurrency: true }
);

export const GameState = mongoose.model("GameState", gameStateSchema);
