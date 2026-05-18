import mongoose, { Schema } from "mongoose";

const roundHistorySchema = new Schema(
  {
    roomId: { type: Schema.Types.ObjectId, ref: "Room", required: true, index: true },
    round: { type: Number, required: true },
    playerResults: { type: [Schema.Types.Mixed], default: [] },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

export const RoundHistory = mongoose.model("RoundHistory", roundHistorySchema);
