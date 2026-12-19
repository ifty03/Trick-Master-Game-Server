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
    // Short code friends can type or share (e.g. K7M2QX). Made on first use.
    friendCode: { type: String, default: undefined },
    // Last time the app was open, for "Seen 2 h ago" on friends lists.
    lastSeenAt: { type: Date, default: null },
    // Stay off the public leaderboards (This week, All players). Friends still see you.
    hideFromRankings: { type: Boolean, default: false },
  },
  { timestamps: true }
);

profileSchema.index({ friendCode: 1 }, { unique: true, sparse: true });

export const Profile = mongoose.model("Profile", profileSchema);
