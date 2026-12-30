const http = require("http");
const WebSocket = require("ws");

const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 15;
const BR_MIN_PLAYERS = 1;
const BR_QUEUE_SECONDS = 15;

const server = http.createServer((req, res) => {
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*"
  });

  res.end(JSON.stringify({
    name: "MO7 ARENA",
    status: "online",
    battleRoyale: true,
    maxPlayers: MAX_PLAYERS
  }));
});

const wss = new WebSocket.Server({
  server,
  maxPayload: 32 * 1024
});

const rooms = new Map();
const brQueue = new Map();
const matches = new Map();
const lootMatches = new Map();

let matchCounter = 0;

const cleanName = v =>
  String(v || "").trim().slice(0, 16) || "لاعب";

const send = (ws, data) => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
};

const broadcast = (players, data, except = null) => {
  for (const ws of players.values()) {
    if (ws !== except) send(ws, data);
  }
};

const info = ws => ({
  id: ws.id,
  name: ws.playerName,
  look: ws.look
});

function makeCode() {
  let code;

  do {
    const digits = Math.random() < 0.5 ? 4 : 5;
    const min = digits === 4 ? 1000 : 10000;
    const span = digits === 4 ? 9000 : 90000;

    code = String(
      Math.floor(min + Math.random() * span)
    );
  } while (rooms.has(code));

  return code;
}

function newRoom(code, isPublic, map) {
  const room = {
    code,
    isPublic,
    map: String(map || "city").slice(0, 20),
    players: new Map()
  };

  rooms.set(code, room);

  return room;
}

function leave(ws) {
  const room = ws.room;

  if (!room) return;

  ws.room = null;
  room.players.delete(ws.id);

  broadcast(room.players, {
    type: "player_left",
    id: ws.id,
    name: ws.playerName
  });

  if (!room.players.size) {
    rooms.delete(room.code);
  }
}

// ===============================
// BATTLE ROYALE
// ===============================

const BR_MAP = {
  name: "MO7 ISLAND",
  width: 4000,
  height: 4000,

  bus: {
    start: {
      x: -2000,
      z: -1500
    },

    end: {
      x: 2000,
      z: 1500
    }
  },

  mo7Position: {
    x: 0,
    y: 0,
    z: 0
  },

  chests: [
    { id: "chest_01", x: -1200, z: -900 },
    { id: "chest_02", x: -700, z: -1300 },
    { id: "chest_03", x: 900, z: -1100 },
    { id: "chest_04", x: 1300, z: -500 },
    { id: "chest_05", x: 1100, z: 900 },
    { id: "chest_06", x: 400, z: 1400 },
    { id: "chest_07", x: -900, z: 1100 },
    { id: "chest_08", x: -1400, z: 300 },
    { id: "chest_09", x: 200, z: -700 },
    { id: "chest_10", x: -300, z: 700 },
    { id: "chest_11", x: 1500, z: 1300 },
    { id: "chest_12", x: -1500, z: -1500 }
  ]
};

const BR_WEAPONS = [
  "AR",
  "SMG",
  "SHOTGUN",
  "SNIPER",
  "HEAL",
  "SHIELD"
];

const BR_PICKUP_DISTANCE = 5.5;
const BR_MAX_HIT_DISTANCE = 180;
const BR_HIT_COOLDOWN_MS = 90;

function distance2D(a, b) {
  if (!a || !b) return Infinity;

  return Math.hypot(
    Number(a.x) - Number(b.x),
    Number(a.z) - Number(b.z)
  );
}

function publicLoot(loot) {
  return [...loot.values()].map(v => ({
    id: v.id,
    type: v.type,
    x: v.x,
    z: v.z,
    taken: !!v.taken,
    item: v.item || null
  }));
}

function syncLoot(match, recipient = null) {
  const payload = {
    type: "br_loot_sync",
    matchId: match.id,
    loot: publicLoot(match.loot)
  };

  if (recipient) {
    send(recipient, payload);
  } else {
    broadcast(match.players, payload);
  }
}

function spawnDroppedLoot(
  match,
  x,
  z,
  item,
  ownerId = null
) {
  const id =
    "drop_" +
    Date.now().toString(36) +
    "_" +
    Math.random().toString(36).slice(2, 8);

  const loot = {
    id,
    type: "drop",
    x: Number(x) || 0,
    z: Number(z) || 0,
    taken: false,
    item: String(item || "AR"),
    ownerId
  };

  match.loot.set(id, loot);

  broadcast(match.players, {
    type: "br_loot_spawn",
    matchId: match.id,
    loot: publicLoot(
      new Map([[id, loot]])
    )[0]
  });

  return loot;
}

let queueTimer = null;
let queueSeconds = 0;

function brSendQueue() {
  const players = [...brQueue.values()];

  for (const ws of players) {
    send(ws, {
      type: "br_queue",
      players: players.length,
      maxPlayers: MAX_PLAYERS,
      countdown: queueSeconds,

      status:
        players.length >= BR_MIN_PLAYERS
          ? "ready"
          : "waiting"
    });
  }
}

function removeFromQueue(ws) {
  brQueue.delete(ws.id);
  ws.brQueued = false;

  if (
    brQueue.size < BR_MIN_PLAYERS &&
    queueTimer
  ) {
    clearInterval(queueTimer);
    queueTimer = null;
    queueSeconds = 0;
  }

  brSendQueue();
}

function startQueueTimer() {
  if (
    queueTimer ||
    brQueue.size < BR_MIN_PLAYERS
  ) {
    return;
  }

  queueSeconds = BR_QUEUE_SECONDS;

  brSendQueue();

  queueTimer = setInterval(() => {
    if (brQueue.size < BR_MIN_PLAYERS) {
      clearInterval(queueTimer);

      queueTimer = null;
      queueSeconds = 0;

      brSendQueue();

      return;
    }

    queueSeconds--;

    brSendQueue();

    if (queueSeconds <= 0) {
      clearInterval(queueTimer);

      queueTimer = null;

      startBattleRoyale();
    }
  }, 1000);
}

function brJoin(ws) {
  if (ws.brMatch) {
    send(ws, {
      type: "br_error",
      message: "أنت بالفعل داخل مباراة باتل رويال"
    });

    return;
  }

  if (brQueue.has(ws.id)) {
    brSendQueue();
    return;
  }

  leave(ws);

  if (brQueue.size >= MAX_PLAYERS) {
    send(ws, {
      type: "br_error",
      message: "طابور باتل رويال ممتلئ، حاول بعد قليل"
    });

    return;
  }

  ws.brQueued = true;
  ws.playerName = cleanName(ws.playerName);

  brQueue.set(ws.id, ws);

  send(ws, {
    type: "br_queue_joined",
    message: "تم دخول طابور باتل رويال"
  });

  brSendQueue();

  startQueueTimer();
}

function createLoot() {
  const loot = new Map();

  for (const chest of BR_MAP.chests) {
    loot.set(chest.id, {
      id: chest.id,
      type: "chest",
      x: chest.x,
      z: chest.z,
      taken: false,
      item: null
    });
  }

  loot.set("MO7_SPECIAL", {
    id: "MO7_SPECIAL",
    type: "special",
    x: BR_MAP.mo7Position.x,
    z: BR_MAP.mo7Position.z,
    taken: false,
    item: "MO7"
  });

  return loot;
}

function startBattleRoyale() {
  const players = [...brQueue.values()]
    .filter(
      ws => ws.readyState === WebSocket.OPEN
    )
    .slice(0, MAX_PLAYERS);

  brQueue.clear();
  queueSeconds = 0;

  for (const ws of players) {
    ws.brQueued = false;
  }

  brSendQueue();

  if (players.length < BR_MIN_PLAYERS) {
    return;
  }

  matchCounter++;

  const id =
    "BR-" +
    Date.now() +
    "-" +
    matchCounter;

  const match = {
    id,
    phase: "bus",
    players: new Map(),
    loot: createLoot(),
    createdAt: Date.now(),
    phaseStartedAt: Date.now(),
    timer: null,
    winner: null
  };

  matches.set(id, match);
  lootMatches.set(id, match.loot);

  players.forEach(ws => {
    ws.brMatch = match;
    ws.brAlive = true;
    ws.brLanded = false;
    ws.brJumped = false;

    ws.brHP = 100;
    ws.brShield = 0;

    ws.brKills = 0;
    ws.brStreak = 0;
    ws.brXP = 0;

    ws.brInventory = [];
    ws.brWeapon = "";

    ws.brPosition = {
      x: 0,
      z: 0
    };

    ws.brLastHitAt = 0;

    match.players.set(ws.id, ws);
  });

  const roster = players.map(ws => ({
    ...info(ws),
    alive: true,
    landed: false
  }));

  for (const ws of players) {
    send(ws, {
      type: "br_match_found",
      matchId: id,
      map: BR_MAP,
      phase: match.phase,
      players: roster,
      playerId: ws.id,
      inventory: [],
      specialWeapon: "MO7"
    });

    send(ws, {
      type: "br_phase",
      matchId: id,
      phase: "bus",
      duration: 15,
      message: "استعد! الباص بدأ التحرك"
    });
  }

  for (const ws of players) {
    syncLoot(match, ws);
  }

  match.timer = setInterval(() => {
    updateBattleRoyale(match);
  }, 1000);
}

function updateBattleRoyale(match) {
  if (!matches.has(match.id)) return;

  const alive = [...match.players.values()]
    .filter(ws => ws.brAlive);

  if (
    (match.players.size >= 2 && alive.length <= 1) ||
    (match.players.size === 1 && alive.length === 0)
  ) {
    finishBattleRoyale(
      match,
      alive[0] || null
    );
  }
}

function changeBRPhase(
  match,
  phase,
  duration,
  message
) {
  match.phase = phase;
  match.phaseStartedAt = Date.now();

  broadcast(match.players, {
    type: "br_phase",
    matchId: match.id,
    phase,
    duration,
    message
  });
}

function finishBattleRoyale(match, winner) {
  if (!matches.has(match.id)) return;

  clearInterval(match.timer);

  match.phase = "ended";
  match.winner = winner ? winner.id : null;

  for (const ws of match.players.values()) {
    const won = winner && winner.id === ws.id;

    if (won) {
      ws.brXP += 500;
    }

    send(ws, {
      type: "br_match_end",
      matchId: match.id,

      winner: winner
        ? info(winner)
        : null,

      won: !!won,
      kills: ws.brKills || 0,
      streak: ws.brStreak || 0,
      xp: ws.brXP || 0
    });

    ws.brMatch = null;
    ws.brAlive = false;
    ws.brLanded = false;
    ws.brJumped = false;
    ws.brHP = 0;
    ws.brInventory = [];
  }

  matches.delete(match.id);
  lootMatches.delete(match.id);
}

function brLand(ws, msg) {
  const match = ws.brMatch;

  if (!match || !ws.brAlive) return;

  ws.brJumped = true;
  ws.brLanded = true;

  const x = Number(msg.x);
  const z = Number(msg.z);

  if (
    Number.isFinite(x) &&
    Number.isFinite(z)
  ) {
    ws.brPosition = {
      x: Math.max(-2000, Math.min(2000, x)),
      z: Math.max(-2000, Math.min(2000, z))
    };
  }

  broadcast(match.players, {
    type: "br_player_landed",
    id: ws.id,
    name: ws.playerName,
    position: ws.brPosition || null
  });

  const allLanded = [...match.players.values()]
    .every(
      p => !p.brAlive || p.brLanded
    );

  if (
    allLanded &&
    match.phase !== "active"
  ) {
    changeBRPhase(
      match,
      "active",
      0,
      "بدأت المعركة! ابحث عن الصناديق والأسلحة"
    );
  }
}

function brJump(ws) {
  const match = ws.brMatch;

  if (
    !match ||
    !ws.brAlive ||
    ws.brLanded
  ) {
    return;
  }

  ws.brJumped = true;

  broadcast(match.players, {
    type: "br_player_jumped",
    id: ws.id,
    name: ws.playerName
  }, ws);
}

function brDamage(ws, msg) {
  const match = ws.brMatch;

  if (
    !match ||
    !ws.brAlive ||
    !ws.brLanded
  ) {
    return;
  }

  const targetId = String(msg.targetId || "");

  const victim = match.players.get(targetId);

  if (
    !victim ||
    victim === ws ||
    !victim.brAlive
  ) {
    return;
  }

  // The client reports a hit; the server applies strict rate, range and damage limits.
  // This is not full server-side raycasting, because the current client sends no authoritative shot trace.

  const now = Date.now();

  if (
    now - (ws.brLastHitAt || 0) <
    BR_HIT_COOLDOWN_MS
  ) {
    return;
  }

  if (
    distance2D(
      ws.brPosition,
      victim.brPosition
    ) > BR_MAX_HIT_DISTANCE
  ) {
    return;
  }

  ws.brLastHitAt = now;

  const requested = Number(msg.dmg);

  const damage = Math.max(
    1,
    Math.min(
      65,
      Number.isFinite(requested)
        ? requested
        : 15
    )
  );

  let remaining = damage;

  const shieldDamage = Math.min(
    Number(victim.brShield) || 0,
    remaining
  );

  victim.brShield = Math.max(
    0,
    (Number(victim.brShield) || 0) -
    shieldDamage
  );

  remaining -= shieldDamage;

  victim.brHP = Math.max(
    0,
    (Number(victim.brHP) || 100) -
    remaining
  );

  send(victim, {
    type: "mp_hit",
    from: ws.id,
    targetId: victim.id,
    dmg: damage,
    hp: victim.brHP,
    shield: victim.brShield
  });

  if (victim.brHP <= 0) {
    brEliminate(ws, {
      victimId: victim.id
    });
  }
}

function brPickup(ws, msg) {
  const match = ws.brMatch;

  if (
    !match ||
    !ws.brAlive ||
    !ws.brLanded ||
    match.phase === "ended"
  ) {
    return;
  }

  const lootId = String(
    msg.lootId || ""
  ).slice(0, 60);

  const loot = match.loot.get(lootId);

  if (!loot || loot.taken) {
    send(ws, {
      type: "br_pickup_failed",
      lootId,
      message: "الغنيمة غير موجودة أو تم أخذها بالفعل"
    });

    return;
  }

  if (
    distance2D(
      ws.brPosition,
      loot
    ) > BR_PICKUP_DISTANCE
  ) {
    send(ws, {
      type: "br_pickup_failed",
      lootId,
      message: "اقترب من الغنيمة أولاً"
    });

    return;
  }

  // Opening a chest creates a real, shared ground drop;
  // the player must pick it up separately.

  if (loot.type === "chest") {
    loot.taken = true;

    const item = BR_WEAPONS[
      Math.floor(
        Math.random() * BR_WEAPONS.length
      )
    ];

    const drop = spawnDroppedLoot(
      match,
      loot.x,
      loot.z,
      item
    );

    broadcast(match.players, {
      type: "br_loot_taken",
      lootId,
      playerId: ws.id,
      item: null
    });

    send(ws, {
      type: "br_chest_opened",
      lootId,
      dropId: drop.id,
      item
    });

    return;
  }

  loot.taken = true;

  const item = String(
    loot.item || "AR"
  );

  if (item === "HEAL") {
    ws.brHP = Math.min(
      100,
      ws.brHP + 35
    );

  } else if (item === "SHIELD") {
    ws.brShield = Math.min(
      100,
      ws.brShield + 50
    );

  } else {
    ws.brWeapon = item;

    ws.brInventory = ws.brInventory.filter(
      x => x === "HEAL" || x === "SHIELD"
    );

    ws.brInventory.push(item);
  }

  send(ws, {
    type: "br_pickup_success",
    lootId,
    item,
    inventory: ws.brInventory,
    hp: ws.brHP,
    shield: ws.brShield
  });

  broadcast(match.players, {
    type: "br_loot_taken",
    lootId,
    playerId: ws.id,
    item
  }, ws);
}

function brEliminate(ws, msg) {
  const match = ws.brMatch;

  if (!match || !ws.brAlive) return;

  const victimId = String(
    msg.victimId || ""
  );

  const victim = match.players.get(victimId);

  if (
    !victim ||
    victim === ws ||
    !victim.brAlive
  ) {
    return;
  }

  victim.brAlive = false;
  victim.brStreak = 0;

  const dropped = [
    victim.brWeapon,
    ...(victim.brInventory || [])
  ].filter(Boolean);

  if (
    victim.brLanded &&
    victim.brPosition
  ) {
    dropped.slice(0, 6).forEach(
      (item, index) => {
        const angle =
          index *
          (
            Math.PI * 2 /
            Math.max(
              1,
              Math.min(dropped.length, 6)
            )
          );

        spawnDroppedLoot(
          match,
          victim.brPosition.x +
            Math.cos(angle) * 1.8,

          victim.brPosition.z +
            Math.sin(angle) * 1.8,

          item
        );
      }
    );
  }

  victim.brInventory = [];
  victim.brWeapon = "";

  ws.brKills = (ws.brKills || 0) + 1;
  ws.brStreak = (ws.brStreak || 0) + 1;
  ws.brXP = (ws.brXP || 0) + 100;

  send(ws, {
    type: "br_kill_confirmed",
    victimId,
    kills: ws.brKills,
    streak: ws.brStreak,
    xp: ws.brXP
  });

  send(victim, {
    type: "br_eliminated",
    killer: info(ws),
    killerId: ws.id,
    kills: victim.brKills || 0
  });

  broadcast(match.players, {
    type: "mp_ko",
    killerId: ws.id,
    victimId: victim.id
  });

  broadcast(match.players, {
    type: "br_player_eliminated",
    victimId,
    killerId: ws.id,
    victimName: victim.playerName,
    killerName: ws.playerName
  });

  const alive = [...match.players.values()]
    .filter(p => p.brAlive);

  if (alive.length <= 1) {
    finishBattleRoyale(
      match,
      alive[0] || null
    );
  }
}

function brLeave(ws) {
  removeFromQueue(ws);

  const match = ws.brMatch;

  if (!match) return;

  ws.brAlive = false;
  ws.brMatch = null;

  broadcast(match.players, {
    type: "br_player_left",
    id: ws.id,
    name: ws.playerName
  }, ws);

  match.players.delete(ws.id);

  const alive = [...match.players.values()]
    .filter(p => p.brAlive);

  if (match.players.size === 0) {
    clearInterval(match.timer);

    matches.delete(match.id);
    lootMatches.delete(match.id);

  } else if (
    alive.length <= 1 &&
    match.players.size >= 2
  ) {
    finishBattleRoyale(
      match,
      alive[0] || null
    );
  }
}

// ===============================
// WEBSOCKET CONNECTION
// ===============================

wss.on("connection", ws => {
  ws.id = Math.random()
    .toString(36)
    .slice(2, 10);

  ws.room = null;
  ws.alive = true;

  ws.brQueued = false;
  ws.brMatch = null;
  ws.brAlive = false;
  ws.brInventory = [];

  ws.on("pong", () => {
    ws.alive = true;
  });

  ws.on("error", () => {});

  ws.on("message", raw => {
    let msg;

    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (
      !msg ||
      typeof msg !== "object"
    ) {
      return;
    }

    // الاسم والمظهر

    if (msg.type === "profile") {
      ws.playerName = cleanName(msg.name);
      ws.look = msg.look;

      if (ws.room) {
        broadcast(ws.room.players, {
          type: "player_update",
          player: info(ws)
        }, ws);
      }

      return;
    }

    if (msg.type === "join") {
      if (ws.brMatch || ws.brQueued) {
        brLeave(ws);
      }

      leave(ws);

      ws.playerName = cleanName(msg.name);
      ws.look = msg.look;

      let room;

      if (msg.mode === "create") {
        const isPublic =
          msg.visibility === "public";

        let code = String(msg.code || "")
          .replace(/\D/g, "")
          .slice(0, 5);

        if (
          isPublic ||
          code.length < 4 ||
          rooms.has(code)
        ) {
          code = makeCode();
        }

        room = newRoom(
          code,
          isPublic,
          msg.map
        );

      } else if (msg.mode === "join") {
        room = rooms.get(
          String(msg.code || "")
            .replace(/\D/g, "")
            .slice(0, 5)
        );

        if (!room || room.isPublic) {
          return send(ws, {
            type: "error",
            message: "مفيش غرفة بالكود ده"
          });
        }

      } else {
        room = [...rooms.values()]
          .filter(
            r =>
              r.isPublic &&
              r.players.size < MAX_PLAYERS
          )
          .sort(
            (a, b) =>
              b.players.size - a.players.size
          )[0] ||
          newRoom(
            makeCode(),
            true,
            msg.map
          );
      }

      if (room.players.size >= MAX_PLAYERS) {
        return send(ws, {
          type: "error",
          message: "الغرفة كاملة"
        });
      }

      const others = [
        ...room.players.values()
      ].map(info);

      room.players.set(ws.id, ws);
      ws.room = room;

      send(ws, {
        type: "joined",
        id: ws.id,
        room: room.isPublic ? "" : room.code,
        public: room.isPublic,
        map: room.map,
        players: others
      });

      broadcast(room.players, {
        type: "player_joined",
        player: info(ws)
      }, ws);

      return;
    }

    if (msg.type === "leave") {
      leave(ws);
      return;
    }

    // دخول طابور باتل رويال

    if (msg.type === "br_join") {
      ws.playerName = cleanName(
        msg.name || ws.playerName
      );

      ws.look = msg.look || ws.look;

      brJoin(ws);

      return;
    }

    // مغادرة الطابور أو المباراة

    if (msg.type === "br_leave") {
      brLeave(ws);
      return;
    }

    // القفز من الباص

    if (msg.type === "br_jump") {
      brJump(ws);
      return;
    }

    // الهبوط

    if (msg.type === "br_land") {
      brLand(ws, msg);
      return;
    }

    // ضرر لاعبي باتل رويال

    if (
      msg.type === "mp_hit" &&
      ws.brMatch
    ) {
      brDamage(ws, msg);
      return;
    }

    // رسائل KO القديمة لا تحدد نتيجة باتل رويال

    if (
      msg.type === "mp_ko" &&
      ws.brMatch
    ) {
      return;
    }

    // التقاط الغنائم

    if (msg.type === "br_pickup") {
      brPickup(ws, msg);
      return;
    }

    // الإقصاء لا يُقبل كأمر مباشر من العميل.
    // السيرفر وحده يستدعيه بعد احتساب الضرر.

    if (msg.type === "br_eliminate") {
      return;
    }

    if (
      msg.type === "br_inventory" &&
      ws.brMatch &&
      ws.brAlive
    ) {
      // Keep only bounded display metadata;
      // authoritative weapon ownership is server-managed.

      ws.brClientInventory =
        Array.isArray(msg.items)
          ? msg.items
              .slice(0, 12)
              .map(v => String(v).slice(0, 40))
          : [];

      return;
    }

    // تحديث حركة لاعب باتل رويال

    if (msg.type === "br_state") {
      const match = ws.brMatch;

      if (!match || !ws.brAlive) {
        return;
      }

      const pos = msg.position || {};

      if (
        Number.isFinite(Number(pos.x)) &&
        Number.isFinite(Number(pos.z))
      ) {
        ws.brPosition = {
          x: Math.max(
            -2000,
            Math.min(2000, Number(pos.x))
          ),

          z: Math.max(
            -2000,
            Math.min(2000, Number(pos.z))
          )
        };
      }

      broadcast(match.players, {
        type: "br_state",
        id: ws.id,
        from: ws.id,
        position: msg.position,
        rotation: msg.rotation,
        animation: msg.animation,
        landed: ws.brLanded
      }, ws);

      return;
    }

    // تحديث حركة ومؤثرات لاعبي باتل رويال

    if (
      ws.brMatch &&
      ws.brAlive &&
      (
        msg.type === "state" ||
        msg.type === "mp_shoot"
      )
    ) {
      broadcast(ws.brMatch.players, {
        ...msg,
        id: ws.id,
        from: ws.id
      }, ws);

      return;
    }

    // تحديثات الرومات القديمة

    if (!ws.room) return;

    if (msg.type === "profile") {
      ws.playerName = cleanName(msg.name);
      ws.look = msg.look;

      return broadcast(ws.room.players, {
        type: "player_update",
        player: info(ws)
      }, ws);
    }

    if (![
      "state",
      "away",
      "mp_shoot",
      "mp_hit",
      "mp_ko"
    ].includes(msg.type)) {
      return;
    }

    broadcast(ws.room.players, {
      ...msg,
      id: ws.id,
      from: ws.id
    }, ws);
  });

  ws.on("close", () => {
    brLeave(ws);
    leave(ws);
  });
});

// ===============================
// CONNECTION HEARTBEAT
// ===============================

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) {
      ws.terminate();
      continue;
    }

    ws.alive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => {
  console.log(
    "MO7 ARENA Server ON",
    PORT
  );
});
