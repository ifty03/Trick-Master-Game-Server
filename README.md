# CardGame Server

Node.js + Express + MongoDB (Mongoose) + Socket.io backend for the TrickMaster card game.

## Setup

```bash
cd D:\CardGameServer
npm install
cp .env.example .env   # edit MONGODB_URI and CLERK_SECRET_KEY
npm run dev
```

Server runs at `http://localhost:5000`.

## Environment

| Variable | Description |
|----------|-------------|
| `PORT` | HTTP port (default 5000) |
| `MONGODB_URI` | MongoDB connection string |
| `CLERK_SECRET_KEY` | Clerk secret for JWT verification |
| `CORS_ORIGIN` | CORS origin (`*` for dev) |

## API

All routes except `/api/health` require `Authorization: Bearer <clerk_session_token>`.

- `GET /api/health`
- `POST /api/profiles/sync` — `{ username }`
- `GET /api/rooms?status=waiting`
- `POST /api/rooms` — create room
- `GET /api/rooms/search/:shortId`
- `GET /api/rooms/:id`
- `POST /api/rooms/:id/join`
- `DELETE /api/rooms/:id/leave`
- `POST /api/rooms/:id/start`
- `POST /api/rooms/:id/quit` — leave a running game (the autopilot plays the seat)
- `POST /api/rooms/:id/disconnect` — app is closing; marks the player away
- `GET /api/game/:roomId` — also counts as rejoining for an away player
- `POST /api/game/:roomId/shuffle-deal` — dealer only
- `POST /api/game/:roomId/bid` — `{ bid }`
- `POST /api/game/:roomId/play` — `{ card }`
- `POST /api/game/:roomId/ready` (alias `next-round`) — any player, on the round results
- `POST /api/game/:roomId/players/:userId/autopilot` — host: let the bot play for someone now
- `POST /api/game/:roomId/players/:userId/kick` — host: remove someone (the bot finishes their seat)
- `POST /api/game/:roomId/end` — host: end the game and save scores

## When players drop or leave

Nobody is ever removed from a running game, so seats, hands and turn order never change.

| Player status | Meaning | Their turn waits |
|---|---|---|
| `online` | connected | 60 s, then the server moves for them |
| `away` | connection lost | 15 s, then they switch to `autopilot` |
| `autopilot` | bot plays until they reconnect | ~1 s |
| `left` | quit or removed; bot plays for the rest of the game, score kept | ~1 s |

- Each game stores its next deadline (`turnDeadline`). One sweeper loop (`src/lib/sweeper.ts`) acts on expired deadlines every second, so a server restart loses nothing.
- Round results: the next round starts when every connected player taps Ready, or after 15 s.
- If the host leaves, or is away for 20 s, the host role passes to the next connected player.
- If fewer than 2 players are still in the game, or nobody has been connected for 5 minutes, the game ends and scores are saved.
- Actions for one room run one at a time (`src/lib/roomLock.ts`). This is per process: running several server instances would need a database lock.

## Tests

```bash
npm test
```

Unit tests for the rules engine and autopilot, plus game scenarios and socket tests against an in-memory MongoDB (downloaded on first run).

## Socket.io events

**Client → server**

- `join:lobby`
- `join:room` (`{ roomId, userId }`) — also marks the player online again
- `leave:room` (roomId)

**Server → client**

- `lobby:updated`
- `room:updated`
- `room:players`
- `game:state`
