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
          },
        ],
      },
    ],
  },
  { timestamps: { createdAt: "completedAt", updatedAt: false } }
);

gameHistorySchema.index({ "players.clerkUserId": 1 });
gameHistorySchema.index({ roomId: 1 }, { unique: true });

export const GameHistory = mongoose.model("GameHistory", gameHistorySchema);
