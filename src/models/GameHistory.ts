import mongoose, { Schema } from "mongoose";

const gameHistorySchema = new Schema(
  {
    roomId: { type: Schema.Types.ObjectId, ref: "Room", required: true },
    roomName: { type: String, required: true },
    creatorId: { type: String, required: true },
    cardsPerPlayer: { type: Number, required: true },
    totalRounds: { type: Number, required: true },
    players: [
      {
        clerkUserId: { type: String, required: true },
        username: { type: String, required: true },
        finalScore: { type: Number, required: true },
        rank: { type: Number, required: true },
      },
    ],
    rounds: [
      {
        roundNumber: { type: Number, required: true },
        playerResults: [
          {
            clerkUserId: { type: String, required: true },
            username: { type: String, required: true },
            bid: { type: Number, required: true },
            collected: { type: Number, required: true },
            pointsEarned: { type: Number, required: true },
            duels: { type: [Schema.Types.Mixed], default: undefined },
          },
        ],
      },
    ],
    roastMode: { type: Boolean, default: false },
    challengeMode: { type: Boolean, default: false },
    // Table settings a rematch keeps.
    friendsOnly: { type: Boolean, default: false },
    allowSpectators: { type: Boolean, default: true },
    botLevel: { type: String, enum: ["easy", "normal", "hard"], default: "normal" },
    // The table's password hash, so a rematch stays private. Never sent out.
    password: { type: String, default: null, select: false },
    // The rematch table, once someone starts one (only one per game).
    rematchRoomId: { type: Schema.Types.ObjectId, default: null },
    roastStats: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: { createdAt: "completedAt", updatedAt: false } }
);

gameHistorySchema.index({ "players.clerkUserId": 1 });
gameHistorySchema.index({ roomId: 1 }, { unique: true });

export const GameHistory = mongoose.model("GameHistory", gameHistorySchema);
