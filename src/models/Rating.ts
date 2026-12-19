import mongoose, { Schema } from "mongoose";

/** A player's Crown Rating. Made on their first rated game. */
const ratingSchema = new Schema(
  {
    clerkUserId: { type: String, required: true, unique: true },
    rating: { type: Number, required: true },
    games: { type: Number, default: 0 },
    peak: { type: Number, required: true },
    lastGameAt: { type: Date, default: null },
  },
  { timestamps: true },
);
ratingSchema.index({ rating: -1 });

export const Rating = mongoose.model("Rating", ratingSchema);
