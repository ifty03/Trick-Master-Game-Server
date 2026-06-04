import { GameState } from "../models/GameState.js";
import { Room } from "../models/Room.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import { RoundHistory } from "../models/RoundHistory.js";
import { GameHistory } from "../models/GameHistory.js";
import {
  allBidsSubmitted,
  allCardsPlayed,
  calculateRoundResults,
  calculateTrickPoints,
  dealCards,
  determineTrickWinner,
  generateDeck,
  getDealerForRound,
  getFirstPlayerSeat,
  getNextBidderSeat,
  getNextSeat,
  shuffledSeatOrders,
  type PlayerInput,
  type TrickCard,
} from "../lib/gameLogic.js";
import { mapGameState, mapRoomPlayer } from "../lib/serialize.js";
import { emitGameState, emitRoomPlayers, emitRoomUpdate } from "../socket/index.js";

async function getPlayersForRoom(roomId: string): Promise<PlayerInput[]> {
  const players = await RoomPlayer.find({ roomId }).sort({ seatOrder: 1 });
  return players.map((p) => ({
    clerkUserId: p.clerkUserId,
    username: p.username,
    seatOrder: p.seatOrder,
  }));
}

async function getRoomPlayersMapped(roomId: string) {
  const players = await RoomPlayer.find({ roomId }).sort({ seatOrder: 1 });
  return players.map((p) => mapRoomPlayer(p));
}

export async function randomizeSeats(roomId: string) {
  const players = await RoomPlayer.find({ roomId });
  const orders = shuffledSeatOrders(players.length);

  await Promise.all(
    players.map((player, index) =>
      RoomPlayer.updateOne({ _id: player._id }, { seatOrder: orders[index] })
    )
  );

  const updated = await getRoomPlayersMapped(roomId);
  emitRoomPlayers(roomId, updated);
  return updated;
}

export async function startGame(roomId: string, hostUserId: string) {
  const room = await Room.findById(roomId);
  if (!room) throw new Error("Room not found");
  if (room.creatorId !== hostUserId) throw new Error("Only the host can start the game");
  if (room.status !== "waiting") throw new Error("Game already started");

  const playerCount = await RoomPlayer.countDocuments({ roomId });
  if (playerCount < 2 || playerCount > 10) {
    throw new Error("Room needs 3–10 players to start");
  }

  const existing = await GameState.findOne({ roomId });
  if (existing) throw new Error("Game already exists");

  await randomizeSeats(roomId);
  const players = await getPlayersForRoom(roomId);
  const dealerSeat = getDealerForRound(1, players.length);
  const hands: Record<string, number[]> = {};

  const initialBids: Record<string, null> = {};
  const initialTricks: Record<string, number> = {};
  const initialScores: Record<string, number> = {};
  players.forEach((p) => {
    initialBids[p.clerkUserId] = null;
    initialTricks[p.clerkUserId] = 0;
    initialScores[p.clerkUserId] = 0;
  });

  const gs = await GameState.create({
    roomId,
    currentRound: 1,
    dealerSeat,
    currentTurnSeat: dealerSeat,
    phase: "dealing",
    hands,
    bids: initialBids,
    bidsRevealed: false,
    tricksCollected: initialTricks,
    currentTrick: [],
    scores: initialScores,
  });

  room.status = "playing";
  room.currentRound = 1;
  await room.save();

  const mapped = mapGameState(gs);
  emitRoomUpdate(roomId, { status: "playing", current_round: 1 });
  emitGameState(roomId, mapped);
  return mapped;
}

export async function shuffleAndDeal(roomId: string, userId: string) {
  const gs = await GameState.findOne({ roomId });
  if (!gs) throw new Error("Game not found");
  if (gs.phase !== "dealing") throw new Error("Not in dealing phase");

  const room = await Room.findById(roomId);
  if (!room) throw new Error("Room not found");

  const players = await getPlayersForRoom(roomId);
  const dealer = players.find((p) => p.seatOrder === gs.dealerSeat);
  if (dealer?.clerkUserId !== userId) throw new Error("Only the dealer can shuffle and deal");

  const deck = generateDeck(players.length * room.cardsPerPlayer);
  const hands = dealCards(deck, players, room.cardsPerPlayer);

  const firstBidder = getFirstPlayerSeat(gs.dealerSeat, players.length);
  gs.hands = hands;
  gs.phase = "bidding";
  gs.currentTurnSeat = firstBidder;
  await gs.save();

  const mapped = mapGameState(gs);
  emitGameState(roomId, mapped);
  return mapped;
}

export async function submitBid(roomId: string, userId: string, bid: number) {
  if (bid < 0 || !Number.isFinite(bid)) throw new Error("Invalid bid");

  const gs = await GameState.findOne({ roomId });
  if (!gs) throw new Error("Game not found");
  if (gs.phase !== "bidding") throw new Error("Not in bidding phase");

  const players = await getPlayersForRoom(roomId);
  const me = players.find((p) => p.clerkUserId === userId);
  if (!me) throw new Error("You are not in this game");
  if (gs.currentTurnSeat !== me.seatOrder) throw new Error("Not your turn to bid");

  const bids = { ...(gs.bids as Record<string, number | null>), [userId]: bid };
  gs.bids = bids;

  if (allBidsSubmitted(bids, players)) {
    gs.bidsRevealed = true;
    gs.phase = "playing";
    gs.currentTurnSeat = getFirstPlayerSeat(gs.dealerSeat, players.length);
  } else {
    const next = getNextBidderSeat(bids, players, me.seatOrder);
    if (next) gs.currentTurnSeat = next;
  }

  await gs.save();
  const mapped = mapGameState(gs);
  emitGameState(roomId, mapped);
  return mapped;
}

export async function playCard(roomId: string, userId: string, card: number) {
  const gs = await GameState.findOne({ roomId });
  if (!gs) throw new Error("Game not found");
  if (gs.phase !== "playing") throw new Error("Not in playing phase");

  const room = await Room.findById(roomId);
  if (!room) throw new Error("Room not found");

  const players = await getPlayersForRoom(roomId);
  const me = players.find((p) => p.clerkUserId === userId);
  if (!me) throw new Error("You are not in this game");
  if (gs.currentTurnSeat !== me.seatOrder) throw new Error("Not your turn");

  const hands = gs.hands as Record<string, number[]>;
  const myHand = hands[userId] ?? [];
  if (!myHand.includes(card)) throw new Error("Card not in your hand");

  const newTrick: TrickCard[] = [
    ...(gs.currentTrick as TrickCard[]),
    {
      clerk_user_id: userId,
      username: me.username,
      seat_order: me.seatOrder,
      card,
    },
  ];

  hands[userId] = myHand.filter((c) => c !== card);
  gs.hands = hands;
  gs.markModified("hands");
  gs.currentTrick = newTrick;

  if (allCardsPlayed(newTrick, players.length)) {
    const winner = determineTrickWinner(newTrick);
    const points = calculateTrickPoints(newTrick);
    const tricksCollected = {
      ...(gs.tricksCollected as Record<string, number>),
      [winner.clerk_user_id]:
        ((gs.tricksCollected as Record<string, number>)[winner.clerk_user_id] ?? 0) + points,
    };
    gs.tricksCollected = tricksCollected;

    const isLastTrick = hands[userId].length === 0;

    if (isLastTrick) {
      const bids = gs.bids as Record<string, number | null>;
      const results = calculateRoundResults(players, bids, tricksCollected);
      const scores = { ...(gs.scores as Record<string, number>) };
      results.forEach((r) => {
        scores[r.clerk_user_id] = (scores[r.clerk_user_id] ?? 0) + r.points_earned;
      });
      gs.scores = scores;
      gs.currentTrick = [];

      await RoundHistory.create({
        roomId,
        round: gs.currentRound,
        playerResults: results,
      });

      const isLastRound = gs.currentRound >= room.totalRounds;
      if (isLastRound) {
        gs.phase = "finished";
        gs.tricksCollected = tricksCollected;
        room.status = "finished";
        await room.save();
        await gs.save();
        await saveGameHistory(roomId);
      } else {
        gs.phase = "scoring";
        gs.tricksCollected = tricksCollected;
        gs.currentTrick = [];
        gs.scores = scores;
      }
    } else {
      gs.tricksCollected = tricksCollected;
      gs.currentTrick = [];
      gs.currentTurnSeat = winner.seat_order;
    }
  } else {
    gs.currentTurnSeat = getNextSeat(newTrick[newTrick.length - 1].seat_order, players.length);
  }

  if (gs.phase !== "finished") {
    await gs.save();
  }
  const mapped = mapGameState(gs);
  emitGameState(roomId, mapped);
  return mapped;
}

export async function getGameState(roomId: string) {
  const gs = await GameState.findOne({ roomId });
  return gs ? mapGameState(gs) : null;
}

export async function continueToNextRound(roomId: string, userId: string) {
  const room = await Room.findById(roomId);
  if (!room) throw new Error("Room not found");
  if (room.creatorId !== userId) throw new Error("Only the host can start the next round");

  const gs = await GameState.findOne({ roomId });
  if (!gs) throw new Error("Game not found");
  if (gs.phase !== "scoring") throw new Error("Game is not in scoring phase");

  const players = await getPlayersForRoom(roomId);
  
  const nextRound = gs.currentRound + 1;
  const newDealerSeat = getDealerForRound(nextRound, players.length);

  const resetBids: Record<string, null> = {};
  const resetTricks: Record<string, number> = {};
  players.forEach((p) => {
    resetBids[p.clerkUserId] = null;
    resetTricks[p.clerkUserId] = 0;
  });

  gs.currentRound = nextRound;
  gs.dealerSeat = newDealerSeat;
  gs.currentTurnSeat = newDealerSeat;
  gs.phase = "dealing";
  gs.hands = {};
  gs.bids = resetBids;
  gs.bidsRevealed = false;
  gs.tricksCollected = resetTricks;
  gs.currentTrick = [];

  room.currentRound = nextRound;
  await room.save();
  await gs.save();

  const mapped = mapGameState(gs);
  emitGameState(roomId, mapped);
  return mapped;
}

export async function saveGameHistory(roomId: string) {
  try {
    const room = await Room.findById(roomId);
    if (!room) return;

    const gs = await GameState.findOne({ roomId });
    if (!gs) return;

    const players = await RoomPlayer.find({ roomId }).sort({ seatOrder: 1 });
    const roundHistories = await RoundHistory.find({ roomId }).sort({ round: 1 });

    // Map players to final standings
    const finalStandings = players
      .map((p) => ({
        clerkUserId: p.clerkUserId,
        username: p.username,
        finalScore: gs.scores[p.clerkUserId] ?? 0,
        rank: 0,
      }))
      .sort((a, b) => b.finalScore - a.finalScore);

    // Assign ranks
    let currentRank = 1;
    for (let i = 0; i < finalStandings.length; i++) {
      if (i > 0 && finalStandings[i].finalScore < finalStandings[i - 1].finalScore) {
        currentRank = i + 1;
      }
      finalStandings[i].rank = currentRank;
    }

    // Compile rounds
    const rounds = roundHistories.map((rh) => ({
      roundNumber: rh.round,
      playerResults: rh.playerResults.map((pr: any) => ({
        clerkUserId: pr.clerk_user_id,
        username: pr.username,
        bid: pr.bid,
        collected: pr.collected,
        pointsEarned: pr.points_earned,
      })),
    }));

    // Create consolidated history
    await GameHistory.create({
      roomId: room._id,
      roomName: room.name,
      creatorId: room.creatorId,
      cardsPerPlayer: room.cardsPerPlayer,
      totalRounds: room.totalRounds,
      players: finalStandings,
      rounds,
    });

    // Cleanup active room documents to stay within free MongoDB storage limits
    await Promise.all([
      RoundHistory.deleteMany({ roomId }),
      GameState.deleteOne({ roomId }),
      RoomPlayer.deleteMany({ roomId }),
      Room.deleteOne({ _id: roomId }),
    ]);

    console.log(`[GameService] Completed game ${roomId} archived, and active records successfully deleted.`);
  } catch (err) {
    console.error(`[GameService] Error saving game history for room ${roomId}:`, err);
  }
}

