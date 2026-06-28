const timers = new Map<string, ReturnType<typeof setTimeout>>();

function key(roomId: string, userId: string) {
  return `${roomId}:${userId}`;
}

export function schedulePlayerRemoval(
  roomId: string,
  userId: string,
  callback: () => void,
  delayMs: number
) {
  const k = key(roomId, userId);
  const existing = timers.get(k);
  if (existing) clearTimeout(existing);
  timers.set(k, setTimeout(callback, delayMs));
}

export function cancelPlayerRemoval(roomId: string, userId: string) {
  const k = key(roomId, userId);
  const existing = timers.get(k);
  if (existing) {
    clearTimeout(existing);
    timers.delete(k);
  }
}
