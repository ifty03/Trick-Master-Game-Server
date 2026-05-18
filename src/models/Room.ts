import mongoose, { Schema } from "mongoose";

const roomSchema = new Schema(
  {
    name: { type: String, required: true },
    creatorId: { type: String, required: true, index: true },
    status: { type: String, enum: ["waiting", "playing", "finished"], default: "waiting" },
    cardsPerPlayer: { type: Number, required: true, default: 10 },
    totalRounds: { type: Number, required: true, default: 3 },
    currentRound: { type: Number, default: 0 },
    password: { type: String, default: null },
    shortId: { type: String, unique: true, sparse: true, index: true },
  },
  { timestamps: true }
);

export const Room = mongoose.model("Room", roomSchema);
