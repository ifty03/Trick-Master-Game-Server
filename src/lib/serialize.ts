import type { Document, Types } from "mongoose";

export function toId(doc: { _id: Types.ObjectId | string } | null | undefined): string {
  if (!doc) return "";
  return String(doc._id);
}

export function mapProfile(doc: any) {
  return {
    id: toId(doc),
    clerk_user_id: doc.clerkUserId,
    username: doc.username,
    email: doc.email ?? "",
    avatar_url: doc.avatarUrl ?? "",
    created_at: doc.createdAt?.toISOString() ?? new Date().toISOString(),
  };
}

export function mapRoom(doc: any) {
  const d = doc as {
    _id: Types.ObjectId;
    name: string;
    creatorId: string;
    status: string;
    cardsPerPlayer: number;
    totalRounds: number;
    currentRound: number;
    password?: string | null;
    shortId?: string | null;
    createdAt?: Date;
  };
  return {
    id: toId(d),
    name: d.name,
    creator_id: d.creatorId,
    status: d.status,
    cards_per_player: d.cardsPerPlayer,
    total_rounds: d.totalRounds,
    current_round: d.currentRound,
    password: d.password ?? null,
    short_id: d.shortId ?? null,
    created_at: d.createdAt?.toISOString() ?? new Date().toISOString(),
  };
}

export function mapRoomPlayer(doc: any) {
  const d = doc as {
    _id: Types.ObjectId;
    roomId: Types.ObjectId;
    clerkUserId: string;
    username: string;
    avatarUrl: string;
    seatOrder: number;
    joinedAt?: Date;
  };
  return {
    id: toId(d),
    room_id: String(d.roomId),
    clerk_user_id: d.clerkUserId,
    username: d.username,
    avatar_url: d.avatarUrl ?? "",
    seat_order: d.seatOrder,
    joined_at: d.joinedAt?.toISOString() ?? new Date().toISOString(),
  };
}

export function mapGameState(doc: any) {
  const d = doc as {
    _id: Types.ObjectId;
    roomId: Types.ObjectId;
    currentRound: number;
    dealerSeat: number;
    currentTurnSeat: number;
    phase: string;
    hands: Record<string, number[]>;
    bids: Record<string, number | null>;
    bidsRevealed: boolean;
    tricksCollected: Record<string, number>;
    currentTrick: unknown[];
    scores: Record<string, number>;
    updatedAt?: Date;
    waitingForPlayer?: { clerkUserId: string; username: string; rejoinDeadline: Date } | null;
  };
  return {
    id: toId(d),
    room_id: String(d.roomId),
    current_round: d.currentRound,
    dealer_seat: d.dealerSeat,
    current_turn_seat: d.currentTurnSeat,
    phase: d.phase,
    hands: d.hands,
    bids: d.bids,
    bids_revealed: d.bidsRevealed,
    tricks_collected: d.tricksCollected,
    current_trick: d.currentTrick,
    scores: d.scores,
    updated_at: d.updatedAt?.toISOString() ?? new Date().toISOString(),
    waiting_for_player: d.waitingForPlayer
      ? {
          clerk_user_id: d.waitingForPlayer.clerkUserId,
          username: d.waitingForPlayer.username,
          rejoin_deadline: d.waitingForPlayer.rejoinDeadline.toISOString(),
        }
      : null,
  };
}

export function mapGameHistory(doc: any) {
  return {
    id: String(doc._id),
    room_id: String(doc.roomId),
    room_name: doc.roomName,
    creator_id: doc.creatorId,
    cards_per_player: doc.cardsPerPlayer,
    total_rounds: doc.totalRounds,
    completed_at: doc.completedAt?.toISOString() ?? new Date().toISOString(),
    players: (doc.players ?? []).map((p: any) => ({
      clerk_user_id: p.clerkUserId,
      username: p.username,
      final_score: p.finalScore,
      rank: p.rank,
    })),
    rounds: (doc.rounds ?? []).map((r: any) => ({
      round_number: r.roundNumber,
      player_results: (r.playerResults ?? []).map((pr: any) => ({
        clerk_user_id: pr.clerkUserId,
        username: pr.username,
        bid: pr.bid,
        collected: pr.collected,
        points_earned: pr.pointsEarned,
      })),
    })),
  };
}
