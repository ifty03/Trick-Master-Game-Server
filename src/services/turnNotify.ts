// "Your turn" push notifications for players whose app isn't on screen.
// The app tells the server over its socket when it goes to the background.
import { sendPush } from "./pushService.js";
import { isBotId } from "../lib/bots.js";

export interface TurnInfo {
  roomId: string;
  roomName: string;
  phase: string;
  round: number;
  /** Who must act now (undefined for none). */
  actorId?: string;
  /** Changes every turn, so each turn notifies at most once. */
  turnKey: string;
  /** Everyone challenged in this challenge window and still to answer. */
  challengedIds?: { targetId: string; challengerName: string }[];
}

/** Is any of this player's sockets in the room showing the app right now? */
type PresenceCheck = (roomId: string, userId: string) => Promise<boolean>;
let onScreen: PresenceCheck = async () => true;
export const setPresenceCheck = (fn: PresenceCheck) => {
  onScreen = fn;
};

const lastSent = new Map<string, string>();

export async function notifyTurn(t: TurnInfo) {
  const jobs: Promise<unknown>[] = [];
  if (t.actorId && !isBotId(t.actorId) && (t.phase === "bidding" || t.phase === "playing" || t.phase === "dealing")) {
    const key = `${t.roomId}:${t.actorId}`;
    if (lastSent.get(key) !== t.turnKey) {
      lastSent.set(key, t.turnKey);
      jobs.push(
        onScreen(t.roomId, t.actorId).then((visible) =>
          visible
            ? undefined
            : sendPush([t.actorId!], {
                title: "Your turn 🃏",
                body:
                  t.phase === "bidding"
                    ? `Time to bid at ${t.roomName}`
                    : t.phase === "dealing"
                      ? `You're the dealer at ${t.roomName}`
                      : `Your card at ${t.roomName}`,
                data: { type: "turn", room_id: t.roomId },
              })
        )
      );
    }
  }
  for (const c of t.challengedIds ?? []) {
    const key = `${t.roomId}:${c.targetId}:challenge`;
    if (lastSent.get(key) === t.turnKey) continue;
    lastSent.set(key, t.turnKey);
    jobs.push(
      onScreen(t.roomId, c.targetId).then((visible) =>
        visible
          ? undefined
          : sendPush([c.targetId], {
              title: "You've been challenged! ⚔️",
              body: `${c.challengerName} bets you'll miss your bid. Answer fast!`,
              data: { type: "turn", room_id: t.roomId },
            })
      )
    );
  }
  await Promise.all(jobs).catch((err) => console.error("[Push] turn notify failed:", err));
}

/** Forget a finished game. */
export function forgetRoom(roomId: string) {
  for (const k of lastSent.keys()) if (k.startsWith(`${roomId}:`)) lastSent.delete(k);
}
