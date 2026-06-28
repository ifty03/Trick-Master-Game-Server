import mongoose, { Schema } from "mongoose";

const gameStateSchema = new Schema(
  {
    roomId: { type: Schema.Types.ObjectId, ref: "Room", required: true, unique: true, index: true },
    currentRound: { type: Number, default: 1 },
    dealerSeat: { type: Number, default: 1 },
    currentTurnSeat: { type: Number, default: 1 },
    phase: {
      type: String,
      enum: ["dealing", "bidding", "playing", "scoring", "finished"],
      default: "dealing",
    },
    hands: { type: Schema.Types.Mixed, default: {} },
    bids: { type: Schema.Types.Mixed, default: {} },
    bidsRevealed: { type: Boolean, default: false },
    tricksCollected: { type: Schema.Types.Mixed, default: {} },
    currentTrick: { type: [Schema.Types.Mixed], default: [] },
    scores: { type: Schema.Types.Mixed, default: {} },
    waitingForPlayer: {
      type: {
        clerkUserId: { type: String },
        username: { type: String },
        rejoinDeadline: { type: Date },
      },
      default: null,
    },
  },
  { timestamps: { createdAt: true, updatedAt: true }, optimisticConcurrency: true }
);

export const GameState = mongoose.model("GameState", gameStateSchema);
