import mongoose, { Schema } from "mongoose";

const roomPlayerSchema = new Schema(
  {
    roomId: { type: Schema.Types.ObjectId, ref: "Room", required: true, index: true },
    clerkUserId: { type: String, required: true, index: true },
    username: { type: String, required: true },
    avatarUrl: { type: String, default: "" },
    seatOrder: { type: Number, required: true },
    // online: connected · away: connection lost, short grace period ·
    // autopilot: the bot plays until they come back · left: quit, the bot
    // plays their seat for the rest of the game (their score is kept).
    status: {
      type: String,
      enum: ["online", "away", "autopilot", "left"],
      default: "online",
    },
    awaySince: { type: Date, default: null },
  },
  { timestamps: { createdAt: "joinedAt", updatedAt: true } }
);

roomPlayerSchema.index({ roomId: 1, clerkUserId: 1 }, { unique: true });

export const RoomPlayer = mongoose.model("RoomPlayer", roomPlayerSchema);
