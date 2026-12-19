// Push notifications through Expo's push service (works for both iOS and
// Android builds made with EAS). Tokens are saved per profile.
import { Profile } from "../models/Profile.js";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

export interface PushMessage {
  title: string;
  body: string;
  data?: Record<string, unknown>;
  /** Buttons on the notification (set up by the app), e.g. "invite": Join / Decline. */
  categoryId?: string;
  /** Android channel; "invites" rings louder than ordinary game notices. */
  channelId?: string;
  /** iOS: "time-sensitive" breaks through Focus modes. */
  interruptionLevel?: "active" | "passive" | "time-sensitive";
  /** Seconds to keep trying to deliver it; after that it is dropped. */
  ttl?: number;
}

/** Set to false in tests so nothing leaves the machine. */
let enabled = process.env.NODE_ENV !== "test" && process.env.PUSH_DISABLED !== "1";
export const setPushEnabled = (on: boolean) => {
  enabled = on;
};

/** Messages that would have been sent, for tests. */
export const sentForTest: { to: string[]; message: PushMessage }[] = [];

export const isExpoPushToken = (t: unknown): t is string =>
  typeof t === "string" && /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]+\]$/.test(t);

export async function sendPush(userIds: string[], message: PushMessage) {
  if (!userIds.length) return;
  const profiles = await Profile.find({ clerkUserId: { $in: userIds } }).select("pushTokens").lean();
  const tokens = [...new Set(profiles.flatMap((p) => ((p as { pushTokens?: string[] }).pushTokens ?? []).filter(isExpoPushToken)))];
  if (!tokens.length) return;
  if (!enabled) {
    sentForTest.push({ to: tokens, message });
    return;
  }
  // Expo accepts up to 100 messages a request.
  for (let i = 0; i < tokens.length; i += 100) {
    const batch = tokens.slice(i, i + 100).map((to) => ({ to, sound: "default", priority: "high", ...message }));
    const res = await fetch(EXPO_PUSH_URL, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(batch),
    });
    if (!res.ok) throw new Error(`Expo push HTTP ${res.status}`);
    const out = (await res.json()) as { data?: { status: string; details?: { error?: string } }[] };
    // Forget tokens for apps that were uninstalled.
    const dead = (out.data ?? [])
      .map((r, j) => (r.status === "error" && r.details?.error === "DeviceNotRegistered" ? tokens[i + j] : null))
      .filter((t): t is string => !!t);
    if (dead.length) await Profile.updateMany({}, { $pull: { pushTokens: { $in: dead } } });
  }
}
