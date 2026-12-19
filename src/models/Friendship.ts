import mongoose, { Schema } from "mongoose";

/**
 * One row per pair of players. `a` and `b` are the two user ids in sorted order,
 * so a pair can only exist once whoever asked first. `requesterId` is who sent the
 * current request. A declined request is kept (status "declined") so the same
 * person can't send it again straight away.
 */
const friendshipSchema = new Schema(
  {
    a: { type: String, required: true },
    b: { type: String, required: true },
    requesterId: { type: String, required: true },
    status: { type: String, enum: ["pending", "accepted", "declined"], required: true },
    respondedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
friendshipSchema.index({ a: 1, b: 1 }, { unique: true });
friendshipSchema.index({ a: 1, status: 1 });
friendshipSchema.index({ b: 1, status: 1 });
friendshipSchema.index({ requesterId: 1, createdAt: -1 });

export type FriendshipStatus = "pending" | "accepted" | "declined";
export const Friendship = mongoose.model("Friendship", friendshipSchema);
