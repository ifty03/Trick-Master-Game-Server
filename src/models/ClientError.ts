import mongoose, { Schema } from "mongoose";

// Crashes and errors reported by the app (no account needed, unlike Sentry).
// Kept 30 days. Read them with GET /api/admin/errors.
const clientErrorSchema = new Schema(
  {
    message: { type: String, required: true },
    stack: { type: String, default: "" },
    // "boundary" (a screen crashed), "global" (uncaught), "promise", etc.
    kind: { type: String, default: "global" },
    fatal: { type: Boolean, default: false },
    platform: { type: String, default: "" },
    appVersion: { type: String, default: "" },
    screen: { type: String, default: "" },
    userId: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 30 },
  },
  { versionKey: false }
);

export const ClientError = mongoose.model("ClientError", clientErrorSchema);
