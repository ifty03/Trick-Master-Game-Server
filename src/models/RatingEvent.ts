import mongoose, { Schema } from "mongoose";

/**
 * How one rated game changed one player's rating. Also how we know a game was
 * already rated (so it is never counted twice) and who played whom today (for
 * the same-opponent guard).
 */
const ratingEventSchema = new Schema(
  {
    gameId: { type: String, required: true },
    clerkUserId: { type: String, required: true },
    before: { type: Number, required: true },
    after: { type: Number, required: true },
    delta: { type: Number, required: true },
    rank: { type: Number, required: true },
    opponents: { type: [String], default: [] },
    at: { type: Date, required: true },
  },
  { timestamps: false },
);
ratingEventSchema.index({ gameId: 1, clerkUserId: 1 }, { unique: true });
ratingEventSchema.index({ clerkUserId: 1, at: -1 });

export const RatingEvent = mongoose.model("RatingEvent", ratingEventSchema);
