const http = require("http");
const WebSocket = require("ws");
const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 12;
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("MO7 Server OK");
});
const wss = new WebSocket.Server({ server, maxPayload: 8 * 1024 });
const rooms = new Map();   // code -> { code, isPublic, map, players: Map(id -> ws) }

function makeCode() {
  let code;
  do {
    const digits = Math.random() < 0.5 ? 4 : 5;
    const min = digits === 4 ? 1000 : 10000, span = digits === 4 ? 9000 : 90000;
    code = String(Math.floor(min + Math.random() * span));
  } while (rooms.has(code));
  return code;
}
const cleanName = (v) => String(v || "").trim().slice(0, 16) || "لاعب";
const send = (ws, data) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); };
const broadcast = (room, data, except) => { for (const c of room.players.values()) if (c !== except) send(c, data); };
const info = (ws) => ({ id: ws.id, name: ws.playerName, look: ws.look });
function newRoom(code, isPublic, map) {
  const room = { code, isPublic, map: String(map || "city").slice(0, 20), players: new Map() };
  rooms.set(code, room);
  return room;
}
function leave(ws) {
  const room = ws.room;
  if (!room) return;
  ws.room = null;
  room.players.delete(ws.id);
  broadcast(room, { type: "player_left", id: ws.id, name: ws.playerName });
  if (!room.players.size) rooms.delete(room.code);
}

wss.on("connection", (ws) => {
  ws.id = Math.random().toString(36).slice(2, 8);
  ws.room = null;
  ws.alive = true;
  ws.on("pong", () => { ws.alive = true; });
  ws.on("error", () => {});
  ws.on("message", (raw) => {
    let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "join") {
      leave(ws);
      ws.playerName = cleanName(msg.name);
      ws.look = msg.look;
      let room;
      if (msg.mode === "create") {
        const isPublic = msg.visibility === "public";
        let code = String(msg.code || "").replace(/\D/g, "").slice(0, 5);
        if (isPublic || code.length < 4 || rooms.has(code)) code = makeCode();
        room = newRoom(code, isPublic, msg.map);
      } else if (msg.mode === "join") {
        // by code: private rooms only (public rooms have no code)
        room = rooms.get(String(msg.code || "").replace(/\D/g, "").slice(0, 5));
        if (!room || room.isPublic) return send(ws, { type: "error", message: "مفيش غرفة بالكود ده" });
      } else {
        // random: public rooms only, fullest first
        room = [...rooms.values()].filter(r => r.isPublic && r.players.size < MAX_PLAYERS)
          .sort((a, b) => b.players.size - a.players.size)[0] || newRoom(makeCode(), true, msg.map);
      }
      if (room.players.size >= MAX_PLAYERS) return send(ws, { type: "error", message: "الغرفة كاملة" });
      const others = [...room.players.values()].map(info);
      room.players.set(ws.id, ws);
      ws.room = room;
      send(ws, { type: "joined", id: ws.id, room: room.isPublic ? "" : room.code, public: room.isPublic, map: room.map, players: others });
      broadcast(room, { type: "player_joined", player: info(ws) }, ws);
      return;
    }
    if (msg.type === "leave") return leave(ws);
    if (!ws.room) return;
    if (msg.type === "profile") {
      ws.playerName = cleanName(msg.name);
      ws.look = msg.look;
      return broadcast(ws.room, { type: "player_update", player: info(ws) }, ws);
    }
    if (!["state", "away", "mp_shoot", "mp_hit", "mp_ko"].includes(msg.type)) return;
    broadcast(ws.room, { ...msg, id: ws.id, from: ws.id }, ws);
  });
  ws.on("close", () => leave(ws));
});

// keeps connections alive and drops dead ones
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log("MO7 server on", PORT));
