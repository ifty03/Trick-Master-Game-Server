import type { Document, Types } from "mongoose";

export function toId(doc: { _id: Types.ObjectId | string } | null | undefined): string {
  if (!doc) return "";
  return String(doc._id);
}

export function mapProfile(doc: Document & { clerkUserId: string; username: string; createdAt?: Date }) {
  return {
    id: toId(doc),
    clerk_user_id: doc.clerkUserId,
    username: doc.username,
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
    seatOrder: number;
    joinedAt?: Date;
  };
  return {
    id: toId(d),
    room_id: String(d.roomId),
    clerk_user_id: d.clerkUserId,
    username: d.username,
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
  };
}
