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
- `GET /api/game/:roomId`
- `POST /api/game/:roomId/begin-bidding`
- `POST /api/game/:roomId/bid` — `{ bid }`
- `POST /api/game/:roomId/play` — `{ card }`

## Socket.io events

**Client → server**

- `join:lobby`
- `join:room` (roomId)
- `leave:room` (roomId)

**Server → client**

- `lobby:updated`
- `room:updated`
- `room:players`
- `game:state`
