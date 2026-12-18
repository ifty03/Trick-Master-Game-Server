// Runs actions for the same room one at a time (in this process). Without it, a
// player's move, an autopilot move and a reconnect can load the same GameState
// at once; one save then fails with a VersionError and a move is lost.
// If the server ever runs as several instances, replace this with a database lock.

const tails = new Map<string, Promise<unknown>>();

export function withRoomLock<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
  const prev = tails.get(roomId) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  tails.set(roomId, tail);
  tail.then(() => {
    if (tails.get(roomId) === tail) tails.delete(roomId);
  });
  return run;
}
