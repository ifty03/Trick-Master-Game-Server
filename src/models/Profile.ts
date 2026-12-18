import mongoose, { Schema } from "mongoose";

const profileSchema = new Schema(
  {
    clerkUserId: { type: String, required: true, unique: true, index: true },
    username: { type: String, required: true },
    email: { type: String, default: "" },
    avatarUrl: { type: String, default: "" },
    // Expo push tokens, one per phone. Never sent to other players.
    pushTokens: { type: [String], default: [] },
    // Players this person blocked: their tables are hidden and their invites dropped.
    blockedIds: { type: [String], default: [] },
  },
  { timestamps: true }
);

export const Profile = mongoose.model("Profile", profileSchema);
