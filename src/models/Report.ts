import mongoose, { Schema } from "mongoose";

// A player reporting another player's name or behaviour, or a table's name.
// Reviewed by the owner through GET /api/admin/reports.
const reportSchema = new Schema(
  {
    reporterId: { type: String, required: true, index: true },
    targetUserId: { type: String, default: null, index: true },
    roomId: { type: String, default: null },
    // What was shown when it was reported, so it can be judged later.
    targetName: { type: String, default: "" },
    roomName: { type: String, default: "" },
    reason: { type: String, enum: ["name", "behaviour", "cheating", "other"], required: true },
    note: { type: String, default: "" },
    status: { type: String, enum: ["open", "done"], default: "open", index: true },
  },
  { timestamps: true }
);

export const Report = mongoose.model("Report", reportSchema);
