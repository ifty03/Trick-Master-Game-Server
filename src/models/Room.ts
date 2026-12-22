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
    // Roast moments (slap, punch, nicknames) for whoever misses their bid.
    roastMode: { type: Boolean, default: false },
    // Challenge mode: duels after the bids are revealed. Off unless the app asks
    // for it, so tables made by older app versions (which can't show it) skip it.
    challengeMode: { type: Boolean, default: false },
    // Players invited by someone at the table (rematch, recent players): they
    // can join a private table without typing its password.
    invitedIds: { type: [String], default: [] },
    // Invited players who said no (shown to the table, so the host knows).
    declinedIds: { type: [String], default: [] },
    // Only the host's friends (and invited players) can see and join it.
    friendsOnly: { type: Boolean, default: false },
    // Others may watch the game (the host can turn it off).
    allowSpectators: { type: Boolean, default: true },
    // Practice game against bots (never listed in the lobby).
    practice: { type: Boolean, default: false },
    // How well its bots play.
    botLevel: { type: String, enum: ["easy", "normal", "hard"], default: "normal" },
    // Set on a rematch table: the game it follows.
    rematchOf: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true }
);

export const Room = mongoose.model("Room", roomSchema);
