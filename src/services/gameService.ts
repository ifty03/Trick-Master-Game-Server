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
import { cancelPlayerRemoval } from "../lib/disconnectTimeouts.js";
import { mapGameState, mapRoomPlayer } from "../lib/serialize.js";
import { emitGameState, emitRoomPlayers, emitRoomUpdate } from "../socket/index.js";
import { clearGameTimeout, resetGameTimeout } from "../lib/gameTimeouts.js";
import { clearTurnTimeout, resetTurnTimeout } from "../lib/turnTimeouts.js";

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
    throw new Error("Room needs 2–10 players to start");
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

  resetGameTimeout(roomId);
  resetTurnTimeout(roomId);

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

  resetGameTimeout(roomId);
  resetTurnTimeout(roomId);

  const mapped = mapGameState(gs);
  emitGameState(roomId, mapped);
  return mapped;
}

export async function submitBid(roomId: string, userId: string, bid: number) {
  if (!Number.isFinite(bid) || !Number.isInteger(bid) || bid < 0) {
    throw new Error("Bid must be a non-negative whole number");
  }

  const room = await Room.findById(roomId);
  if (!room) throw new Error("Room not found");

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
  resetGameTimeout(roomId);
  resetTurnTimeout(roomId);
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
        clearGameTimeout(roomId);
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
    resetGameTimeout(roomId);
    resetTurnTimeout(roomId);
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
  resetGameTimeout(roomId);
  resetTurnTimeout(roomId);

  const mapped = mapGameState(gs);
  emitGameState(roomId, mapped);
  return mapped;
}

export async function removePlayerFromActiveGame(roomId: string, userId: string): Promise<void> {
  try {
    const room = await Room.findById(roomId);
    if (!room || room.status !== "playing") return;

    const gs = await GameState.findOne({ roomId });
    if (!gs) return;

    const target = await RoomPlayer.findOne({ roomId, clerkUserId: userId });
    if (!target) return;

    const removedSeat = target.seatOrder;
    await RoomPlayer.deleteOne({ _id: target._id });

    const remaining = await RoomPlayer.find({ roomId }).sort({ seatOrder: 1 });

    // A game can't continue with fewer than 2 players — finish it. The remaining
    // player (if any) is sent a "finished" state so they leave the table to the
    // leaderboard, then the game is archived.
    if (remaining.length <= 1) {
      gs.phase = "finished";
      gs.waitingForPlayer = null;
      await gs.save();
      cancelPlayerRemoval(roomId, userId);
      emitGameState(roomId, mapGameState(gs));
      await saveGameHistory(roomId);
      return;
    }

    // Helper: next valid seat in sorted remaining seats after a given seat
    const sortedSeats = remaining.map((p) => p.seatOrder).sort((a, b) => a - b);
    const nextSeatAfter = (seat: number) =>
      sortedSeats.find((s) => s > seat) ?? sortedSeats[0];

    const remainingPlayers: PlayerInput[] = remaining.map((p) => ({
      clerkUserId: p.clerkUserId,
      username: p.username,
      seatOrder: p.seatOrder,
    }));

    // Clean GameState maps
    const hands = { ...(gs.hands as Record<string, number[]>) };
    const bids = { ...(gs.bids as Record<string, number | null>) };
    const tricksCollected = { ...(gs.tricksCollected as Record<string, number>) };
    const scores = { ...(gs.scores as Record<string, number>) };

    delete hands[userId];
    delete bids[userId];
    delete tricksCollected[userId];
    delete scores[userId];

    gs.hands = hands;
    gs.bids = bids;
    gs.tricksCollected = tricksCollected;
    gs.scores = scores;
    gs.markModified("hands");
    gs.markModified("bids");
    gs.markModified("tricksCollected");
    gs.markModified("scores");

    // currentTrick cleanup: remove their entry, then check if trick is now complete
    let currentTrick = [...(gs.currentTrick as TrickCard[])];
    const hadCardInTrick = currentTrick.some((c) => c.clerk_user_id === userId);
    if (hadCardInTrick) {
      currentTrick = currentTrick.filter((c) => c.clerk_user_id !== userId);
      gs.currentTrick = currentTrick;

      if (currentTrick.length > 0 && currentTrick.length === remainingPlayers.length) {
        const winner = determineTrickWinner(currentTrick);
        const points = calculateTrickPoints(currentTrick);
        tricksCollected[winner.clerk_user_id] = (tricksCollected[winner.clerk_user_id] ?? 0) + points;
        gs.tricksCollected = tricksCollected;
        gs.markModified("tricksCollected");
        gs.currentTrick = [];
        gs.currentTurnSeat = winner.seat_order;

        const isLastTrick = Object.values(hands).every((h) => (h as number[]).length === 0);
        if (isLastTrick) {
          const results = calculateRoundResults(remainingPlayers, bids, tricksCollected);
          const newScores = { ...scores };
          results.forEach((r) => {
            newScores[r.clerk_user_id] = (newScores[r.clerk_user_id] ?? 0) + r.points_earned;
          });
          gs.scores = newScores;
          gs.markModified("scores");

          await RoundHistory.create({ roomId, round: gs.currentRound, playerResults: results });

          if (gs.currentRound >= room.totalRounds) {
            gs.phase = "finished";
            room.status = "finished";
            await room.save();
            gs.waitingForPlayer = null;
            await gs.save();
            clearGameTimeout(roomId);
            await saveGameHistory(roomId);
            return;
          } else {
            gs.phase = "scoring";
          }
        }
      }
    }

    // Advance turn if it was this player's turn
    if (gs.currentTurnSeat === removedSeat) {
      gs.currentTurnSeat = nextSeatAfter(removedSeat);
    }

    // Advance dealer if this player was the dealer
    if (gs.dealerSeat === removedSeat) {
      gs.dealerSeat = nextSeatAfter(removedSeat);
    }

    // Transfer host if this player was creator and game needs host actions
    if (room.creatorId === userId && (gs.phase === "scoring" || gs.phase === "dealing")) {
      room.creatorId = remaining[0].clerkUserId;
      await room.save();
    }

    // Bidding phase: check if all remaining players have now bid
    if (gs.phase === "bidding" && allBidsSubmitted(bids, remainingPlayers)) {
      gs.bidsRevealed = true;
      gs.phase = "playing";
      const dealerIdx = sortedSeats.findIndex((s) => s === gs.dealerSeat);
      gs.currentTurnSeat = sortedSeats[(dealerIdx + 1) % sortedSeats.length];
    }

    // Renumber remaining players to a contiguous 1..N so the modular turn math
    // (getNextSeat / getDealerForRound / getFirstPlayerSeat) stays valid. Without
    // this, gaps in seat numbers send the turn to a seat nobody occupies and the
    // game freezes. All seat references set above are still in the OLD numbering,
    // so remap them through the same map.
    const seatMap = new Map<number, number>();
    remaining.forEach((p, idx) => seatMap.set(p.seatOrder, idx + 1));

    await Promise.all(
      remaining.map((p) => {
        const ns = seatMap.get(p.seatOrder)!;
        const update = RoomPlayer.updateOne({ _id: p._id }, { seatOrder: ns });
        p.seatOrder = ns;
        return update;
      })
    );

    gs.currentTurnSeat = seatMap.get(gs.currentTurnSeat) ?? 1;
    gs.dealerSeat = seatMap.get(gs.dealerSeat) ?? 1;
    gs.currentTrick = (gs.currentTrick as TrickCard[]).map((c) => ({
      ...c,
      seat_order: seatMap.get(c.seat_order) ?? c.seat_order,
    }));
    gs.markModified("currentTrick");

    gs.waitingForPlayer = null;
    cancelPlayerRemoval(roomId, userId);

    await gs.save();
    resetGameTimeout(roomId);
    resetTurnTimeout(roomId);

    const mapped = mapGameState(gs);
    const mappedPlayers = remaining.map((p) => mapRoomPlayer(p));
    emitGameState(roomId, mapped);
    emitRoomPlayers(roomId, mappedPlayers);

    console.log(`[Rejoin] Player ${userId} removed from room ${roomId}.`);
  } catch (err) {
    console.error(`[Rejoin] Error removing player ${userId} from room ${roomId}:`, err);
  }
}

export async function saveGameHistory(roomId: string) {
  // The game is over — stop both the inactivity and per-turn timers.
  clearGameTimeout(roomId);
  clearTurnTimeout(roomId);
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

