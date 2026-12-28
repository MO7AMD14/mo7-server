const http = require("http");
const WebSocket = require("ws");

const PORT = process.env.PORT || 8080;
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("MO7 Server OK");
});

const wss = new WebSocket.Server({ server });
const rooms = new Map();

function makeCode() {
  const digits = Math.random() < 0.5 ? 4 : 5;
  const min = digits === 4 ? 1000 : 10000;
  const max = digits === 4 ? 9000 : 90000;
  return String(Math.floor(min + Math.random() * max));
}

wss.on("connection", (ws) => {
  let currentRoom = null;
  let playerId = Math.random().toString(36).slice(2, 8);

  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === "join") {
      const mode = msg.mode || "random";
      let code = String(msg.code || "").replace(/\D/g, "").slice(0, 5);

      if (mode === "create") {
        if (!code || rooms.has(code)) code = makeCode();
        rooms.set(code, new Set());
      } else if (mode === "random") {
        const existing = [...rooms.keys()];
        code = existing.length ? existing[0] : makeCode();
        if (!rooms.has(code)) rooms.set(code, new Set());
      } else {
        if (!code) return;
        if (!rooms.has(code)) rooms.set(code, new Set());
      }

      currentRoom = code;
      rooms.get(code).add(ws);
      ws.send(JSON.stringify({ type: "joined", room: code, id: playerId }));
      return;
    }

    if (currentRoom && rooms.has(currentRoom)) {
      for (const client of rooms.get(currentRoom)) {
        if (client !== ws && client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify({ ...msg, from: playerId }));
        }
      }
    }
  });

  ws.on("close", () => {
    if (currentRoom && rooms.has(currentRoom)) {
      rooms.get(currentRoom).delete(ws);
      if (rooms.get(currentRoom).size === 0) rooms.delete(currentRoom);
    }
  });
});

server.listen(PORT, () => console.log("MO7 server on", PORT));