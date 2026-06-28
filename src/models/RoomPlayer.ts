import mongoose, { Schema } from "mongoose";

const roomPlayerSchema = new Schema(
  {
    roomId: { type: Schema.Types.ObjectId, ref: "Room", required: true, index: true },
    clerkUserId: { type: String, required: true, index: true },
    username: { type: String, required: true },
    avatarUrl: { type: String, default: "" },
    seatOrder: { type: Number, required: true },
    disconnectedAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: "joinedAt", updatedAt: true } }
);

roomPlayerSchema.index({ roomId: 1, clerkUserId: 1 }, { unique: true });

export const RoomPlayer = mongoose.model("RoomPlayer", roomPlayerSchema);
