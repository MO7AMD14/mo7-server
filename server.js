const http = require("http");
const WebSocket = require("ws");

const PORT = process.env.PORT || 8080;
const MAX_HP = 150;
const START_SHIELD = 50;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("MO7 Server OK");
});

const wss = new WebSocket.Server({ server });
const rooms = new Map(); // code -> Map(playerId -> { ws, id, name, look, state })

function makeCode() {
  const digits = Math.random() < 0.5 ? 4 : 5;
  const min = digits === 4 ? 1000 : 10000;
  const span = digits === 4 ? 9000 : 90000;
  return String(Math.floor(min + Math.random() * span));
}

function broadcast(roomCode, payload, excludeId = null) {
  const room = rooms.get(roomCode);
  if (!room) return;
  const raw = JSON.stringify(payload);
  for (const [pid, p] of room.entries()) {
    if (pid !== excludeId && p.ws.readyState === WebSocket.OPEN) {
      p.ws.send(raw);
    }
  }
}

function leaveRoom(playerId, currentRoom) {
  if (!currentRoom || !rooms.has(currentRoom)) return;
  const room = rooms.get(currentRoom);
  room.delete(playerId);
  broadcast(currentRoom, { type: "player_left", id: playerId });
  if (room.size === 0) rooms.delete(currentRoom);
}

wss.on("connection", (ws) => {
  let currentRoom = null;
  const playerId = "p_" + Math.random().toString(36).slice(2, 8);

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === "check_room") {
      const code = String(msg.code || "").replace(/\D/g, "").slice(0, 5);
      ws.send(JSON.stringify({
        type: "check_result",
        room: code,
        exists: rooms.has(code)
      }));
      return;
    }

    if (msg.type === "join") {
      const mode = msg.mode || "random";
      let code = String(msg.code || "").replace(/\D/g, "").slice(0, 5);

      if (mode === "create") {
        if (!code || code.length < 4 || rooms.has(code)) {
          do {
            code = makeCode();
          } while (rooms.has(code));
        }
        if (!rooms.has(code)) rooms.set(code, new Map());
      } else if (mode === "random") {
        const existing = [...rooms.keys()];
        code = existing.length ? existing[0] : makeCode();
        if (!rooms.has(code)) rooms.set(code, new Map());
      } else {
        if (!code || !rooms.has(code)) {
          ws.send(JSON.stringify({ type: "error", message: "الرمز غير موجود على السيرفر" }));
          return;
        }
      }

      if (currentRoom) leaveRoom(playerId, currentRoom);
      currentRoom = code;
      const room = rooms.get(code);

      const playerRecord = {
        ws,
        id: playerId,
        name: String(msg.name || "لاعب MO7").slice(0, 16),
        look: msg.look || null,
        state: { x: 0, y: 0, z: 14, yaw: 0, walk: 0, hp: MAX_HP, shield: START_SHIELD }
      };
      room.set(playerId, playerRecord);

      const existingPlayers = [];
      for (const [pid, p] of room.entries()) {
        if (pid !== playerId) {
          existingPlayers.push({ id: pid, name: p.name, look: p.look, state: p.state });
        }
      }

      ws.send(JSON.stringify({
        type: "joined",
        room: code,
        id: playerId,
        players: existingPlayers
      }));

      broadcast(code, {
        type: "player_joined",
        player: { id: playerId, name: playerRecord.name, look: playerRecord.look, state: playerRecord.state }
      }, playerId);
      return;
    }

    if (!currentRoom || !rooms.has(currentRoom)) return;
    const room = rooms.get(currentRoom);
    const me = room.get(playerId);
    if (!me) return;

    if (msg.type === "state") {
      me.state = {
        x: Number(msg.x) || 0,
        y: Number(msg.y) || 0,
        z: Number(msg.z) || 0,
        yaw: Number(msg.yaw) || 0,
        walk: Number(msg.walk) || 0,
        hp: Math.max(0, Math.min(MAX_HP, Number(msg.hp) ?? me.state.hp)),
        shield: Math.max(0, Math.min(100, Number(msg.shield) ?? me.state.shield))
      };
      broadcast(currentRoom, { type: "state", id: playerId, ...me.state }, playerId);
      return;
    }

    if (msg.type === "mp_shoot") {
      broadcast(currentRoom, { ...msg, from: playerId }, playerId);
      return;
    }

    if (msg.type === "mp_hit") {
      const target = room.get(msg.targetId);
      if (!target) return;

      let dmg = Math.max(1, Number(msg.dmg) || 15);
      if (target.state.shield > 0) {
        const absorbed = Math.min(target.state.shield, dmg);
        target.state.shield -= absorbed;
        dmg -= absorbed;
      }
      target.state.hp = Math.max(0, (target.state.hp ?? MAX_HP) - dmg);

      broadcast(currentRoom, {
        type: "mp_hit",
        from: playerId,
        targetId: msg.targetId,
        dmg: Number(msg.dmg) || 15,
        hp: target.state.hp,
        shield: target.state.shield
      });

      if (target.state.hp <= 0) {
        target.state.hp = MAX_HP;
        target.state.shield = START_SHIELD;
        broadcast(currentRoom, {
          type: "mp_ko",
          from: playerId,
          killerId: playerId,
          victimId: msg.targetId
        });
      }
      return;
    }

    if (msg.type === "mp_ko") {
      broadcast(currentRoom, { ...msg, from: playerId }, playerId);
    }
  });

  ws.on("close", () => leaveRoom(playerId, currentRoom));
});

server.listen(PORT, () => console.log("MO7 server on", PORT));
