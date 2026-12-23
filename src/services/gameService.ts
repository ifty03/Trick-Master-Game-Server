import mongoose from "mongoose";
import { GameState } from "../models/GameState.js";
import { Room } from "../models/Room.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import { RoundHistory } from "../models/RoundHistory.js";
import { GameHistory } from "../models/GameHistory.js";
import { shuffledSeatOrders, type PlayerInput } from "../lib/gameLogic.js";
import {
  applyBid,
  caughtOut,
  issueChallenge,
  pendingChallenges,
  respondChallenge,
  startPlay,
  applyPlay,
  currentActor,
  deal,
  initialState,
  nextRound,
  type EngineState,
} from "../lib/engine.js";
import { chooseBid, choosePlay } from "../lib/autopilot.js";
import { countAutoMove, countMove, recordFinish, recordStart } from "./analytics.js";
import {
  ABANDON_MS,
  STALE_GAME_MS,
  isStale,
  HOST_HANDOVER_MS,
  TURN_MS,
  deadlineFor,
  isBot,
  type PlayerStatus,
} from "../lib/deadlines.js";
import { withRoomLock } from "../lib/roomLock.js";
import { mapGameState, mapRoomPlayer } from "../lib/serialize.js";
import { emitGameState, emitRoomPlayers, emitRoomUpdate } from "../socket/index.js";
import { missedBid, ROAST_SCORING_MS } from "../lib/roast.js";
import { invalidateRoast } from "./roastService.js";
import { forgetRoom, notifyTurn } from "./turnNotify.js";
import { withdrawInvites } from "./inviteService.js";
import { rateFinishedGame } from "./ratingService.js";
import { BOT_CHALLENGE_CHANCE, botLevelOf, isBotId } from "../lib/bots.js";
import { botBrain, botView, cautionOf } from "../lib/botBrain.js";

// ---------------------------------------------------------------------------
// Loading and saving
// ---------------------------------------------------------------------------

type RoomDoc = InstanceType<typeof Room>;
type GameDoc = InstanceType<typeof GameState>;
type PlayerDoc = InstanceType<typeof RoomPlayer>;

interface Ctx {
  roomId: string;
  room: RoomDoc;
  gs: GameDoc;
  docs: PlayerDoc[];
  players: PlayerInput[];
}

async function load(roomId: string): Promise<Ctx | null> {
  const [room, gs, docs] = await Promise.all([
    Room.findById(roomId),
    GameState.findOne({ roomId }),
    RoomPlayer.find({ roomId }).sort({ seatOrder: 1 }),
  ]);
  if (!room || !gs) return null;
  return {
    roomId,
    room,
    gs,
    docs,
    players: docs.map((p) => ({ clerkUserId: p.clerkUserId, username: p.username, seatOrder: p.seatOrder })),
  };
}

async function mustLoad(roomId: string): Promise<Ctx> {
  const ctx = await load(roomId);
  if (!ctx) throw new Error("Game not found");
  return ctx;
}

/** Serialize work per room, and retry once if another writer beat us to the save. */
function locked<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
  return withRoomLock(roomId, async () => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof mongoose.Error.VersionError) return fn();
      throw err;
    }
  });
}

function engineState(gs: GameDoc): EngineState {
  return {
    phase: gs.phase as EngineState["phase"],
    currentRound: gs.currentRound,
    dealerSeat: gs.dealerSeat,
    currentTurnSeat: gs.currentTurnSeat,
    hands: (gs.hands ?? {}) as Record<string, number[]>,
    bids: (gs.bids ?? {}) as Record<string, number | null>,
    bidsRevealed: gs.bidsRevealed,
    tricksCollected: (gs.tricksCollected ?? {}) as Record<string, number>,
    currentTrick: (gs.currentTrick ?? []) as EngineState["currentTrick"],
    scores: (gs.scores ?? {}) as Record<string, number>,
    challenges: (gs.challenges ?? []) as EngineState["challenges"],
    lastTrick: (gs.lastTrick ?? []) as EngineState["currentTrick"],
    challengeStake: gs.challengeStake ?? undefined,
    lastChallenged: (gs.lastChallenged ?? {}) as Record<string, string>,
  };
}

function writeState(gs: GameDoc, s: EngineState) {
  gs.phase = s.phase;
  gs.currentRound = s.currentRound;
  gs.dealerSeat = s.dealerSeat;
  gs.currentTurnSeat = s.currentTurnSeat;
  gs.hands = s.hands;
  gs.bids = s.bids;
  gs.bidsRevealed = s.bidsRevealed;
  gs.tricksCollected = s.tricksCollected;
  gs.currentTrick = s.currentTrick;
  gs.scores = s.scores;
  gs.challenges = s.challenges ?? [];
  gs.lastTrick = s.lastTrick ?? [];
  gs.lastChallenged = s.lastChallenged ?? {};
  for (const k of ["hands", "bids", "tricksCollected", "currentTrick", "scores", "challenges", "lastTrick", "lastChallenged"]) gs.markModified(k);
}

function statusOf(ctx: Ctx, userId: string | undefined): PlayerStatus | undefined {
  return ctx.docs.find((d) => d.clerkUserId === userId)?.status as PlayerStatus | undefined;
}

/** Set the deadline for whoever must act next. */
function schedule(ctx: Ctx, now = Date.now()) {
  const s = engineState(ctx.gs);
  const actor = currentActor(s, ctx.players);
  const status = statusOf(ctx, actor?.clerkUserId);
  let deadline = deadlineFor(s.phase, status, now);
  // A bot leading a fresh trick waits for the trick-won animation to finish.
  if (deadline && isBot(status) && s.phase === "playing" && s.currentTrick.length === 0) {
    deadline = new Date(deadline.getTime() + 2000);
  }
  // Roast mode: give everyone time to roast whoever missed their bid.
  if (deadline && s.phase === "scoring" && ctx.room.roastMode && missedBid(s.bids, s.tricksCollected).length > 0) {
    deadline = new Date(now + ROAST_SCORING_MS);
  }
  ctx.gs.turnDeadline = deadline;
}

function publishPlayers(ctx: Ctx) {
  emitRoomPlayers(ctx.roomId, ctx.docs.map((d) => mapRoomPlayer(d)));
}

async function commit(ctx: Ctx) {
  await ctx.gs.save();
  invalidateRoast(ctx.roomId);
  const mapped = mapGameState(ctx.gs);
  emitGameState(ctx.roomId, mapped);
  pushTurn(ctx);
  return mapped;
}

/** Push "your turn" / "you've been challenged" to players whose app is in the background. */
function pushTurn(ctx: Ctx) {
  const s = engineState(ctx.gs);
  const actor = currentActor(s, ctx.players);
  const nameOf = (uid: string) => ctx.players.find((p) => p.clerkUserId === uid)?.username ?? "Someone";
  void notifyTurn({
    roomId: ctx.roomId,
    roomName: ctx.room.name,
    phase: s.phase,
    round: s.currentRound,
    actorId: actor?.clerkUserId,
    turnKey: `${s.currentRound}:${s.phase}:${s.currentTurnSeat}:${s.currentTrick.length}:${Object.values(s.tricksCollected).reduce((a, b) => a + b, 0)}`,
    challengedIds: pendingChallenges(s).map((c) => ({ targetId: c.targetId, challengerName: nameOf(c.challengerId) })),
  });
}

async function finishGame(ctx: Ctx, reason?: string) {
  ctx.gs.phase = "finished";
  ctx.gs.turnDeadline = null;
  ctx.room.status = "finished";
  await ctx.room.save();
  await ctx.gs.save();
  invalidateRoast(ctx.roomId);
  const mapped = mapGameState(ctx.gs);
  emitGameState(ctx.roomId, mapped);
  emitRoomUpdate(ctx.roomId, { status: "finished", ...(reason ? { reason } : {}) });
  await saveGameHistory(ctx.roomId);
  // Crown Rating: only games played to the end, never practice.
  if (!reason && !ctx.room.practice) {
    const leftIds = ctx.docs.filter((d) => d.status === "left").map((d) => d.clerkUserId);
    await rateFinishedGame(ctx.roomId, leftIds).catch((e) => console.error("[Rating] rate game failed:", e));
  }
  forgetRoom(ctx.roomId);
  await recordFinish(ctx.roomId, reason, ctx.room.currentRound ?? 0);
  return mapped;
}

// ---------------------------------------------------------------------------
// Game steps (no locking; callers hold the room lock)
// ---------------------------------------------------------------------------

async function stepDeal(ctx: Ctx) {
  writeState(ctx.gs, deal(engineState(ctx.gs), ctx.players, ctx.room.cardsPerPlayer));
  schedule(ctx);
  return commit(ctx);
}

async function stepBid(ctx: Ctx, userId: string, bid: number) {
  writeState(ctx.gs, applyBid(engineState(ctx.gs), ctx.players, userId, bid, { challengeMode: !!ctx.room.challengeMode }));
  if (!isBotId(userId)) countMove(ctx.roomId);
  if (ctx.gs.phase === "challenge") {
    ctx.gs.readyPlayers = [];
    // Nobody here to throw a challenge (all away or bots): go straight to play.
    if (onlineHumans(ctx).length === 0) return stepStartPlay(ctx);
    botsMayChallenge(ctx);
  }
  schedule(ctx);
  return commit(ctx);
}

// ── Challenge window ──

function onlineHumans(ctx: Ctx) {
  return ctx.docs.filter((d) => d.status === "online");
}

/** What a bot can see, at this table's level. */
const seeAs = (ctx: Ctx, botId: string) =>
  botView(engineState(ctx.gs), ctx.players, botId, ctx.room.totalRounds, botLevelOf(ctx.room.botLevel));

/** Practice games: a bot challenges a human whose bid it thinks will probably fail. */
function botsMayChallenge(ctx: Ctx, rand: () => number = Math.random) {
  const bots = ctx.players.filter((p) => isBotId(p.clerkUserId));
  if (!bots.length) return;
  const targets = onlineHumans(ctx).filter((d) => ((ctx.gs.bids as Record<string, number | null>)[d.clerkUserId] ?? 0) > 0);
  for (const t of targets) {
    if (rand() >= BOT_CHALLENGE_CHANCE) continue;
    const seat = [...ctx.players].sort((a, b) => a.seatOrder - b.seatOrder).findIndex((p) => p.clerkUserId === t.clerkUserId);
    const [{ bot, worth }] = bots
      .map((bot) => ({ bot, worth: botBrain.thinkChallenge(seeAs(ctx, bot.clerkUserId), seat) }))
      .sort((a, b) => b.worth - a.worth);
    if (worth <= 0) continue; // nobody likes the odds
    try {
      writeState(ctx.gs, issueChallenge(engineState(ctx.gs), ctx.players, bot.clerkUserId, t.clerkUserId, Date.now()));
    } catch {
      // that bot already threw one, or the target is taken
    }
  }
  stretchWindow(ctx);
}

/** Close the challenge window and play the first card. */
async function stepStartPlay(ctx: Ctx) {
  writeState(ctx.gs, startPlay(engineState(ctx.gs), ctx.players));
  ctx.gs.readyPlayers = [];
  schedule(ctx);
  return commit(ctx);
}

/** Keep the window open long enough for a pending challenge to be answered. */
function stretchWindow(ctx: Ctx) {
  const latest = Math.max(0, ...pendingChallenges(engineState(ctx.gs)).map((c) => c.expiresAt + 300));
  const current = ctx.gs.turnDeadline?.getTime() ?? 0;
  if (latest > current) ctx.gs.turnDeadline = new Date(latest);
}

/** Start early once every online player has said they're done and nothing is pending. */
function everyoneDone(ctx: Ctx) {
  const ready = new Set(ctx.gs.readyPlayers ?? []);
  return pendingChallenges(engineState(ctx.gs)).length === 0 && onlineHumans(ctx).every((d) => ready.has(d.clerkUserId));
}

async function stepPlay(ctx: Ctx, userId: string, card: number) {
  const out = applyPlay(engineState(ctx.gs), ctx.players, userId, card, ctx.room.totalRounds);
  writeState(ctx.gs, out.state);
  if (!isBotId(userId)) countMove(ctx.roomId);
  if (out.roundResults) {
    ctx.gs.lastRoundResults = out.roundResults;
    ctx.gs.markModified("lastRoundResults");
    await RoundHistory.create({
      roomId: ctx.roomId,
      round: out.state.currentRound,
      playerResults: out.roundResults,
    });
  }
  const caught = caughtOut(out.state, out.roundResults ?? []);
  if (out.gameFinished) {
    // The last results show who missed now, not who did a round ago.
    if (ctx.gs.challengeStake) {
      ctx.gs.nicknames = Object.fromEntries(
        Object.entries((ctx.gs.nicknames ?? {}) as Record<string, { id: string }>).filter(([, n]) => n.id !== "chicken"),
      );
      ctx.gs.markModified("nicknames");
    }
    for (const c of caught) await markChicken(ctx, c.id, c.by);
    return finishGame(ctx);
  }
  if (out.state.phase === "scoring") {
    ctx.gs.readyPlayers = [];
    // Last round's nicknames have had their round; a fresh roast begins.
    ctx.gs.nicknames = {};
    ctx.gs.markModified("nicknames");
    for (const c of caught) await markChicken(ctx, c.id, c.by);
  }
  schedule(ctx);
  return commit(ctx);
}

async function stepNextRound(ctx: Ctx) {
  writeState(ctx.gs, nextRound(engineState(ctx.gs), ctx.players));
  ctx.gs.readyPlayers = [];
  ctx.gs.lastRoundResults = [];
  ctx.gs.markModified("lastRoundResults");
  ctx.room.currentRound = ctx.gs.currentRound;
  await ctx.room.save();
  schedule(ctx);
  return commit(ctx);
}

/** Act for whoever is due: the dealer, the bidder, the player, or the round screen. */
async function autoAct(ctx: Ctx) {
  const s = engineState(ctx.gs);
  if (s.phase === "scoring") return stepNextRound(ctx);
  if (s.phase === "challenge") return stepStartPlay(ctx);

  const actor = currentActor(s, ctx.players);
  if (!actor) return;

  // An away player who runs out of time is handed to the autopilot until they return.
  const doc = ctx.docs.find((d) => d.clerkUserId === actor.clerkUserId);
  if (doc && doc.status === "away") {
    doc.status = "autopilot";
    await doc.save();
    publishPlayers(ctx);
  }

  if (s.phase === "dealing") return stepDeal(ctx);

  const hand = s.hands[actor.clerkUserId] ?? [];
  if (isBotId(actor.clerkUserId)) {
    const view = seeAs(ctx, actor.clerkUserId);
    if (s.phase === "bidding") return stepBid(ctx, actor.clerkUserId, botBrain.thinkBid(view, cautionOf(actor.clerkUserId)));
    if (s.phase === "playing") return stepPlay(ctx, actor.clerkUserId, botBrain.thinkPlay(view));
  }
  // The autopilot covering for a human stays simple: being away is never an advantage.
  if (s.phase === "bidding" || s.phase === "playing") countAutoMove(ctx.roomId);
  if (s.phase === "bidding") {
    return stepBid(ctx, actor.clerkUserId, chooseBid(hand, ctx.players.length, ctx.room.cardsPerPlayer));
  }
  if (s.phase === "playing") {
    const needed = (s.bids[actor.clerkUserId] ?? 0) - (s.tricksCollected[actor.clerkUserId] ?? 0);
    return stepPlay(ctx, actor.clerkUserId, choosePlay(hand, s.currentTrick, needed));
  }
}

function activeHumans(ctx: Ctx) {
  return ctx.docs.filter((d) => d.status !== "left");
}

async function transferHostIfNeeded(ctx: Ctx, now = Date.now()) {
  const host = ctx.docs.find((d) => d.clerkUserId === ctx.room.creatorId);
  const hostGone =
    !host ||
    host.status === "left" ||
    (host.status !== "online" && host.awaySince && now - host.awaySince.getTime() >= HOST_HANDOVER_MS);
  if (!hostGone) return false;
  const next = ctx.docs.find((d) => d.status === "online");
  if (!next || next.clerkUserId === ctx.room.creatorId) return false;
  ctx.room.creatorId = next.clerkUserId;
  await ctx.room.save();
  emitRoomUpdate(ctx.roomId, { creator_id: next.clerkUserId });
  return true;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

async function getRoomPlayersMapped(roomId: string) {
  const players = await RoomPlayer.find({ roomId }).sort({ seatOrder: 1 });
  return players.map((p) => mapRoomPlayer(p));
}

export async function randomizeSeats(roomId: string) {
  const players = await RoomPlayer.find({ roomId });
  const orders = shuffledSeatOrders(players.length);
  await Promise.all(
    players.map((player, index) =>
      RoomPlayer.updateOne(
        { _id: player._id },
        { seatOrder: orders[index], status: isBotId(player.clerkUserId) ? "autopilot" : "online", awaySince: null }
      )
    )
  );
  const updated = await getRoomPlayersMapped(roomId);
  emitRoomPlayers(roomId, updated);
  return updated;
}

export function startGame(roomId: string, hostUserId: string) {
  return locked(roomId, async () => {
    const room = await Room.findById(roomId);
    if (!room) throw new Error("Room not found");
    if (room.creatorId !== hostUserId) throw new Error("Only the host can start the game");
    if (room.status !== "waiting") throw new Error("Game already started");

    const playerCount = await RoomPlayer.countDocuments({ roomId });
    if (playerCount < 2 || playerCount > 10) throw new Error("Room needs 2–10 players to start");
    if (await GameState.findOne({ roomId })) throw new Error("Game already exists");

    await randomizeSeats(roomId);
    const docs = await RoomPlayer.find({ roomId }).sort({ seatOrder: 1 });
    const players = docs.map((p) => ({ clerkUserId: p.clerkUserId, username: p.username, seatOrder: p.seatOrder }));
    const s = initialState(players, room.cardsPerPlayer);

    const gs = await GameState.create({ roomId, ...s, readyPlayers: [] });
    room.status = "playing";
    room.currentRound = 1;
    await room.save();

    const ctx: Ctx = { roomId, room, gs, docs, players };
    await recordStart(roomId, room, players.map((p) => p.clerkUserId));
    schedule(ctx);
    await gs.save();

    const mapped = mapGameState(gs);
    emitRoomUpdate(roomId, { status: "playing", current_round: 1 });
    emitGameState(roomId, mapped);
    withdrawInvites(roomId, room.invitedIds, players.map((p) => p.clerkUserId), "started");
    return mapped;
  });
}

// Too late is not an error. A player's tap can arrive after their time ran out
// and the autopilot (or the timer) already did it: then there's nothing to do,
// and they simply get the game as it is now (their screen moves on with it).
// Only real mistakes (a card you don't have, a bad bid) are still refused.
function seatOf(ctx: Ctx, userId: string) {
  return ctx.players.find((p) => p.clerkUserId === userId)?.seatOrder;
}
function mustBeSeated(ctx: Ctx, userId: string) {
  if (seatOf(ctx, userId) === undefined) throw new Error("You are not in this game");
}

export function shuffleAndDeal(roomId: string, userId: string) {
  return locked(roomId, async () => {
    const ctx = await mustLoad(roomId);
    mustBeSeated(ctx, userId);
    if (ctx.gs.phase !== "dealing" || ctx.gs.dealerSeat !== seatOf(ctx, userId)) return mapGameState(ctx.gs);
    return stepDeal(ctx);
  });
}

export function submitBid(roomId: string, userId: string, bid: number) {
  return locked(roomId, async () => {
    const ctx = await mustLoad(roomId);
    mustBeSeated(ctx, userId);
    const already = (ctx.gs.bids as Record<string, number | null> | undefined)?.[userId];
    if (ctx.gs.phase !== "bidding" || ctx.gs.currentTurnSeat !== seatOf(ctx, userId) || (already !== null && already !== undefined)) {
      return mapGameState(ctx.gs);
    }
    return stepBid(ctx, userId, bid);
  });
}

export function playCard(roomId: string, userId: string, card: number) {
  return locked(roomId, async () => {
    const ctx = await mustLoad(roomId);
    mustBeSeated(ctx, userId);
    if (ctx.gs.phase !== "playing" || ctx.gs.currentTurnSeat !== seatOf(ctx, userId)) return mapGameState(ctx.gs);
    return stepPlay(ctx, userId, card);
  });
}

export async function getGameState(roomId: string) {
  const gs = await GameState.findOne({ roomId });
  return gs ? mapGameState(gs) : null;
}

/**
 * A player tapped "Ready" on the round results. The next round starts when every
 * connected player is ready, or when the scoring deadline passes.
 */
export function markReady(roomId: string, userId: string) {
  return locked(roomId, async () => {
    const ctx = await mustLoad(roomId);
    if (!ctx.players.some((p) => p.clerkUserId === userId)) throw new Error("You are not in this game");
    // Ready came in after the round had already moved on (everyone else was ready,
    // or the results timer ran out): nothing to do, just send the game as it is now.
    if (ctx.gs.phase !== "scoring") return mapGameState(ctx.gs);

    const ready = new Set(ctx.gs.readyPlayers ?? []);
    ready.add(userId);
    ctx.gs.readyPlayers = [...ready];

    const waitingFor = ctx.docs.filter((d) => d.status === "online" && !ready.has(d.clerkUserId));
    if (waitingFor.length === 0) return stepNextRound(ctx);
    return commit(ctx);
  });
}

/** How long the last challenge stays on screen before the first card. */
export const CHALLENGE_SHOW_MS = 2500;

/** Throw a challenge at another player during the challenge window. */
export function throwChallenge(roomId: string, userId: string, targetId: string) {
  return locked(roomId, async () => {
    const ctx = await mustLoad(roomId);
    mustBeSeated(ctx, userId);
    if (ctx.gs.phase !== "challenge") return mapGameState(ctx.gs); // the window already closed
    // Practice bots can be challenged too.
    const online = (uid: string) => isBotId(uid) || ctx.docs.find((d) => d.clerkUserId === uid)?.status === "online";
    const now = Date.now();
    writeState(ctx.gs, issueChallenge(engineState(ctx.gs), ctx.players, userId, targetId, now, online));
    if (ctx.gs.challengeStake) {
      // One challenge a round, so the thrower is done. If that was everyone, leave
      // a moment to see it before the first card.
      ctx.gs.readyPlayers = [...new Set([...(ctx.gs.readyPlayers ?? []), userId])];
      const soon = now + CHALLENGE_SHOW_MS;
      if (everyoneDone(ctx) && (ctx.gs.turnDeadline?.getTime() ?? Infinity) > soon) ctx.gs.turnDeadline = new Date(soon);
      return commit(ctx);
    }
    // Old rule: the target answers first.
    if (isBotId(targetId)) {
      const accept = botBrain.thinkAnswer(seeAs(ctx, targetId), cautionOf(targetId));
      writeState(ctx.gs, respondChallenge(engineState(ctx.gs), targetId, accept, now));
      if (!accept) await markChicken(ctx, targetId, userId);
    }
    // Throwing a challenge means you're not done yet.
    ctx.gs.readyPlayers = (ctx.gs.readyPlayers ?? []).filter((u) => u !== userId && u !== targetId);
    stretchWindow(ctx);
    return commit(ctx);
  });
}

/**
 * Missing your bid when challenged (or, in old games, declining) earns the 🐔
 * nickname for the round, and is counted
 * (roastStats.<uid>.chicken) for the player's profile stats. The count is a
 * direct $inc so it can't overwrite roast hits being counted at the same time.
 */
async function markChicken(ctx: Ctx, uid: string, by: string) {
  ctx.gs.nicknames = { ...(ctx.gs.nicknames ?? {}), [uid]: { id: "chicken", by } };
  ctx.gs.markModified("nicknames");
  await GameState.updateOne({ roomId: ctx.roomId }, { $inc: { [`roastStats.${uid}.chicken`]: 1 } });
}

/** Old rule only: accept or decline the challenge thrown at you. Declining earns the 🐔 nickname. */
export function answerChallenge(roomId: string, userId: string, accept: boolean) {
  return locked(roomId, async () => {
    const ctx = await mustLoad(roomId);
    mustBeSeated(ctx, userId);
    const now = Date.now();
    // The window closed, or the challenge ran out: it's over, nothing to answer.
    const mine = engineState(ctx.gs).challenges?.find((c) => c.targetId === userId && c.status === "pending");
    if (ctx.gs.phase !== "challenge" || !mine || now > mine.expiresAt) return mapGameState(ctx.gs);
    const s = respondChallenge(engineState(ctx.gs), userId, accept, now);
    writeState(ctx.gs, s);
    if (!accept) {
      const c = s.challenges!.find((x) => x.targetId === userId && x.status === "declined")!;
      await markChicken(ctx, userId, c.challengerId);
    }
    if (everyoneDone(ctx)) return stepStartPlay(ctx);
    return commit(ctx);
  });
}

/** "I'm done": start play early once everyone is done and nothing is pending. */
export function challengeDone(roomId: string, userId: string) {
  return locked(roomId, async () => {
    const ctx = await mustLoad(roomId);
    mustBeSeated(ctx, userId);
    if (ctx.gs.phase !== "challenge") return mapGameState(ctx.gs);
    ctx.gs.readyPlayers = [...new Set([...(ctx.gs.readyPlayers ?? []), userId])];
    if (everyoneDone(ctx)) return stepStartPlay(ctx);
    return commit(ctx);
  });
}

/** Kept for the existing "next round" endpoint: any player can now press it. */
export const continueToNextRound = markReady;

/** Called by the sweeper when a game's turnDeadline has passed. */
export function handleDeadline(roomId: string) {
  return locked(roomId, async () => {
    const ctx = await load(roomId);
    if (!ctx) return;
    const deadline = ctx.gs.turnDeadline;
    if (!deadline || deadline.getTime() > Date.now()) return; // someone acted in time
    if (ctx.room.status !== "playing" || ctx.gs.phase === "finished") {
      ctx.gs.turnDeadline = null;
      await ctx.gs.save();
      return;
    }
    try {
      await autoAct(ctx);
    } catch (err) {
      // Never leave a table stuck: try again shortly.
      console.error(`[Autopilot] ${roomId} failed, retrying in 5s:`, err);
      const fresh = await GameState.findOne({ roomId });
      if (fresh) {
        fresh.turnDeadline = new Date(Date.now() + 5000);
        await fresh.save();
      }
    }
  });
}

/** Socket dropped (or the app said it is closing). */
export function setPlayerAway(roomId: string, userId: string) {
  return locked(roomId, async () => {
    const ctx = await load(roomId);
    if (!ctx || ctx.room.status !== "playing") return;
    const doc = ctx.docs.find((d) => d.clerkUserId === userId);
    if (!doc || doc.status !== "online") return;

    doc.status = "away";
    doc.awaySince = new Date();
    await doc.save();
    publishPlayers(ctx);

    // If it's their move, shorten the wait.
    const actor = currentActor(engineState(ctx.gs), ctx.players);
    if (actor?.clerkUserId === userId) {
      const shorter = new Date(Date.now() + TURN_MS.away);
      if (!ctx.gs.turnDeadline || ctx.gs.turnDeadline > shorter) ctx.gs.turnDeadline = shorter;
    }
    await commit(ctx);
  });
}

/** Player reconnected or reopened the game: give them their seat back. */
export function setPlayerOnline(roomId: string, userId: string) {
  return locked(roomId, async () => {
    const ctx = await load(roomId);
    if (!ctx || ctx.room.status !== "playing") return;
    const doc = ctx.docs.find((d) => d.clerkUserId === userId);
    if (!doc || doc.status === "online" || doc.status === "left") return;

    doc.status = "online";
    doc.awaySince = null;
    await doc.save();
    publishPlayers(ctx);

    const actor = currentActor(engineState(ctx.gs), ctx.players);
    if (actor?.clerkUserId === userId) {
      const fair = new Date(Date.now() + 30_000);
      if (!ctx.gs.turnDeadline || ctx.gs.turnDeadline < fair) ctx.gs.turnDeadline = fair;
    }
    await commit(ctx);
  });
}

async function markLeft(ctx: Ctx, userId: string) {
  const doc = ctx.docs.find((d) => d.clerkUserId === userId);
  if (!doc) throw new Error("Player not in this game");
  doc.status = "left";
  doc.awaySince = doc.awaySince ?? new Date();
  await doc.save();
  publishPlayers(ctx);

  if (activeHumans(ctx).length < 2) return finishGame(ctx, "not_enough_players");

  await transferHostIfNeeded(ctx);
  const actor = currentActor(engineState(ctx.gs), ctx.players);
  if (actor?.clerkUserId === userId) schedule(ctx);
  return commit(ctx);
}

/** Player chose to quit: the autopilot plays their seat; their score is kept. */
export function leaveGame(roomId: string, userId: string) {
  return locked(roomId, async () => {
    const ctx = await load(roomId);
    if (!ctx || ctx.room.status !== "playing") return;
    if (!ctx.docs.some((d) => d.clerkUserId === userId)) return;
    await markLeft(ctx, userId);
  });
}

async function requireHost(roomId: string, hostId: string, targetId?: string) {
  const ctx = await mustLoad(roomId);
  if (ctx.room.status !== "playing") throw new Error("Game is not running");
  if (ctx.room.creatorId !== hostId) throw new Error("Only the host can do this");
  if (targetId !== undefined) {
    if (targetId === hostId) throw new Error("You can't do this to yourself");
    if (!ctx.docs.some((d) => d.clerkUserId === targetId)) throw new Error("Player not in this game");
  }
  return ctx;
}

/** Host: let the bot play for someone now instead of waiting. */
export function hostSetAutopilot(roomId: string, hostId: string, targetId: string) {
  return locked(roomId, async () => {
    const ctx = await requireHost(roomId, hostId, targetId);
    const doc = ctx.docs.find((d) => d.clerkUserId === targetId)!;
    if (doc.status === "left") return mapGameState(ctx.gs);
    doc.status = "autopilot";
    doc.awaySince = doc.awaySince ?? new Date();
    await doc.save();
    publishPlayers(ctx);
    const actor = currentActor(engineState(ctx.gs), ctx.players);
    if (actor?.clerkUserId === targetId) schedule(ctx);
    return commit(ctx);
  });
}

/** Host: remove someone from the table. The bot finishes their seat. */
export function hostKick(roomId: string, hostId: string, targetId: string) {
  return locked(roomId, async () => markLeft(await requireHost(roomId, hostId, targetId), targetId));
}

/** Host: stop now and save everyone's scores. */
export function hostEndGame(roomId: string, hostId: string) {
  return locked(roomId, async () => finishGame(await requireHost(roomId, hostId), "ended_by_host"));
}

/** Periodic housekeeping: hand over the host role, end abandoned games. */
export function maintain(roomId: string) {
  return locked(roomId, async () => {
    const ctx = await load(roomId);
    if (!ctx || ctx.room.status !== "playing" || ctx.gs.phase === "finished") return;
    const now = Date.now();

    const updatedAt = (ctx.gs as unknown as { updatedAt?: Date }).updatedAt;
    if (isStale(updatedAt, now)) {
      console.log(`[Maintain] ${roomId}: no move for ${STALE_GAME_MS / 60000} min, ending game.`);
      await finishGame(ctx, "abandoned");
      return;
    }

    const nobodyOnline = ctx.docs.every((d) => d.status !== "online");
    if (nobodyOnline) {
      const lastSeen = Math.max(0, ...ctx.docs.map((d) => d.awaySince?.getTime() ?? 0));
      if (now - lastSeen >= ABANDON_MS) {
        console.log(`[Maintain] ${roomId}: nobody online for ${ABANDON_MS / 60000} min, ending game.`);
        await finishGame(ctx, "abandoned");
      }
      return;
    }

    await transferHostIfNeeded(ctx, now);
  });
}

/**
 * After a restart, sockets are gone. Mark connected players as away; they flip
 * back to online when their app reconnects (join:room).
 */
export async function markEveryoneAwayAfterRestart() {
  const rooms = await Room.find({ status: "playing" }, { _id: 1 });
  if (!rooms.length) return 0;
  const roomIds = rooms.map((r) => r._id);
  // `null` also matches players saved before the status field existed.
  const res = await RoomPlayer.updateMany(
    { roomId: { $in: roomIds }, status: { $in: ["online", null] } },
    { $set: { status: "away", awaySince: new Date() } }
  );
  // Games started before deadlines were stored: give them one so the sweeper
  // picks them up.
  await GameState.updateMany(
    { roomId: { $in: roomIds }, phase: { $ne: "finished" }, turnDeadline: null },
    { $set: { turnDeadline: new Date(Date.now() + TURN_MS.away) } }
  );
  return res.modifiedCount;
}

export async function saveGameHistory(roomId: string) {
  try {
    const room = await Room.findById(roomId);
    if (!room) return;

    const gs = await GameState.findOne({ roomId });
    if (!gs) return;

    const players = await RoomPlayer.find({ roomId }).sort({ seatOrder: 1 });
    const roundHistories = await RoundHistory.find({ roomId }).sort({ round: 1 });
    const scores = gs.scores as Record<string, number>;

    const finalStandings = players
      .map((p) => ({
        clerkUserId: p.clerkUserId,
        username: p.username,
        finalScore: scores[p.clerkUserId] ?? 0,
        rank: 0,
      }))
      .sort((a, b) => b.finalScore - a.finalScore);

    let currentRank = 1;
    for (let i = 0; i < finalStandings.length; i++) {
      if (i > 0 && finalStandings[i].finalScore < finalStandings[i - 1].finalScore) currentRank = i + 1;
      finalStandings[i].rank = currentRank;
    }

    const rounds = roundHistories.map((rh) => ({
      roundNumber: rh.round,
      playerResults: rh.playerResults.map((pr: any) => ({
        clerkUserId: pr.clerk_user_id,
        username: pr.username,
        bid: pr.bid,
        collected: pr.collected,
        pointsEarned: pr.points_earned,
        ...(pr.duels?.length ? { duels: pr.duels } : {}),
      })),
    }));

    await GameHistory.create({
      roomId: room._id,
      roomName: room.name,
      creatorId: room.creatorId,
      cardsPerPlayer: room.cardsPerPlayer,
      totalRounds: room.totalRounds,
      players: finalStandings,
      rounds,
      roastMode: !!room.roastMode,
      challengeMode: !!room.challengeMode,
      friendsOnly: !!room.friendsOnly,
      allowSpectators: room.allowSpectators !== false,
      botLevel: botLevelOf(room.botLevel),
      password: room.password ?? null,
      roastStats: gs.roastStats ?? {},
    });

    // Remove the live documents to stay within the free MongoDB storage limit.
    await Promise.all([
      RoundHistory.deleteMany({ roomId }),
      GameState.deleteOne({ roomId }),
      RoomPlayer.deleteMany({ roomId }),
      Room.deleteOne({ _id: roomId }),
    ]);

    invalidateRoast(roomId);
    console.log(`[GameService] Game ${roomId} archived.`);
  } catch (err) {
    console.error(`[GameService] Error saving game history for room ${roomId}:`, err);
  }
}
