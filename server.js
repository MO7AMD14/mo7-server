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
const newSeed = () => 1 + Math.floor(Math.random() * 2147483645);

// مواقع البيوت في باتل رويال (مطابقة لخريطة index.html)
const BR_HOUSES = [[-16.7,-49.3],[11.3,-49.5],[-72.8,22.9],[44.5,-27.9],[70.8,-48.9],[-99,-48.8],[-73.3,-43.8],[77.6,47.3],[73.6,75.4],[105,50.5],[-10.4,76.3],[14.6,104],[83,8.6],[-57.9,-99.1],[-26.7,-102.1],[-37.4,101.8],[58.6,106.8],[-134.3,-59.6],[-129.2,-34.6],[-223.7,-194.2],[-198.3,-218.7],[-167.4,-191.8],[-140,-216.2],[-87.3,-198.6],[-38,-219.3],[-10.8,-199.8],[16,-220.2],[37.8,-192.4],[120.9,-220.4],[147.7,-198.7],[192.4,-196.5],[218.3,-216.9],[220.3,-191.9],[-219.3,-163.9],[-222.7,-139.9],[-115.4,-169.7],[-91,-140.8],[-62.4,-147.9],[63.5,-144.3],[92.9,-144.9],[224,-144.6],[-220.5,-113.5],[-219.1,-89.3],[-172.7,-88.5],[-145.1,-92.3],[-88.6,-95.8],[11.7,-91.2],[94,-115.6],[92.7,-90.5],[170.3,-90.4],[222.4,-91.9],[-217.2,-38.1],[119.7,-59.7],[146.5,-40.6],[166.1,-65.4],[220.6,-65.9],[223.1,-41.4],[-218.6,8.2],[221.8,-15],[-222.4,40.7],[-216.6,66.5],[-169.7,66.2],[-143.4,60],[-113.3,59.9],[-87.9,66.2],[218,62.9],[-223.5,92.8],[-198.6,119.5],[-167.1,111.5],[-141.4,89.1],[-89.5,116.6],[89.3,111.8],[120.8,111.5],[146.1,118.4],[165.3,87.8],[171.6,112.4],[222.9,94.9],[-219,168.3],[-113.1,140.7],[-66.2,172.1],[42,144.5],[95.8,171.6],[218.3,140.5],[-219.4,200.1],[-191.2,220.7],[-165,220.5],[-112.1,217.6],[-62.6,200.1],[-64.9,224.3],[-37.6,219.4],[-11.7,219.5],[15.8,219.7],[61,220.7],[90.7,218.3],[119.8,218.6],[145.2,215.7],[172.2,221.7],[218.6,219.3],[1.3,180],[158.3,183.8],[-189.4,-46]];
function inHouse(x, z) {
  return BR_HOUSES.some(([hx, hz]) => Math.abs(x - hx) < 9 && Math.abs(z - hz) < 8.5);
}
// الزون: [انتظار, مدة التضييق, نصف القطر, الضرر كل ثانية]
const ZONE_STAGES = [[60, 45, 190, 2], [35, 35, 100, 4], [30, 30, 45, 6], [25, 25, 12, 10]];
const ZONE_START = 380;
function newZone() {
  return { x: 0, z: 0, r: ZONE_START, dps: 1, next: 0, shrinking: false, t: 0,
    tx: Math.random() * 180 - 90, tz: Math.random() * 180 - 90 };
}
function zoneKill(match, victim, by = "الزون") {
  if (!victim.brAlive || match.finishing) return;
  victim.brAlive = false;
  if (victim.brPosition) {
    spawnDeathCrate(match, victim.brPosition.x, victim.brPosition.z,
      [victim.brWeapon, ...(victim.brInventory || []), ...(victim.brClientInventory || [])].filter(Boolean),
      victim.id, victim.isBot ? null : victim.brPosition.y);
  }
  const place = brSetPlace(match, victim);
  send(victim, { type: "br_eliminated", killer: { name: by }, killerId: null, weapon: "", weaponName: by, kills: victim.brKills || 0, place, teams: match.teamCount });
  broadcast(match.players, { type: "br_player_eliminated", victimId: victim.id, killerId: null, victimName: victim.playerName, killerName: by });
  const alive = [...match.players.values()].filter(p => p.brAlive);
  if (!alive.some(p => !p.isBot)) scheduleBattleRoyaleFinish(match, null);
  else if (brTeamsAlive(alive) <= 1) scheduleBattleRoyaleFinish(match, alive[0] || null);
}
function updateZone(match) {
  if (match.phase !== "active") return;
  const zone = match.zone;
  zone.t++;
  let time = zone.t, from = ZONE_START;
  zone.shrinking = false;
  zone.next = 0;
  for (const [wait, shrink, to, dps] of ZONE_STAGES) {
    if (time < wait) { zone.r = from; zone.next = wait - time; break; }
    time -= wait;
    zone.dps = dps;
    if (time < shrink) { zone.r = from + (to - from) * (time / shrink); zone.shrinking = true; break; }
    time -= shrink;
    from = zone.r = to;
  }
  const k = (ZONE_START - zone.r) / (ZONE_START - 12);
  zone.x = zone.tx * k;
  zone.z = zone.tz * k;
  broadcast(match.players, { type: "br_zone", x: zone.x, z: zone.z, r: zone.r, next: zone.next, shrinking: zone.shrinking });
  for (const p of [...match.players.values()]) {
    if (!p.brAlive || !p.brLanded || distance2D(p.brPosition, zone) <= zone.r) continue;
    if (!p.isBot) send(p, { type: "br_zone_hit", dmg: zone.dps });
    else if ((p.brHP -= zone.dps) <= 0) zoneKill(match, p);
  }
}

function botSpawn(match) {
  let p = { x: 0, y: 0, z: 0 };
  for (let i = 0; i < 80; i++) {
    const c = { x: Math.random() * 440 - 220, y: 0, z: Math.random() * 440 - 220 };
    if (inHouse(c.x, c.z)) continue;
    p = c;
    if ([...match.players.values()].every(o => !o.isBot || distance2D(o.brPosition, c) > 50)) break;
  }
  return p;
}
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
  look: ws.look || null,
  team: ws.brMatch ? ws.brTeam : undefined,
  isBot: !!ws.isBot,
  alive: ws.brMatch ? !!ws.brAlive : true,
  position: ws.brPosition ? {
    x: Number(ws.brPosition.x) || 0,
    y: Number(ws.brPosition.y) || 0,
    z: Number(ws.brPosition.z) || 0
  } : null,
  rotation: Number(ws.brRotation) || 0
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
    worldSeed: newSeed(),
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
const BR_HIT_COOLDOWN_MS = 120;
const BR_BOT_COUNT = MAX_PLAYERS - 1;
const BR_BOT_TICK_MS = 350;
const BR_BOT_SIGHT = 38;
const BR_BOT_FOV_COS = Math.cos((92 * Math.PI / 180) / 2);
const BR_BOT_DAMAGE_MIN = 4;
const BR_BOT_DAMAGE_MAX = 7;
const BR_BOT_SHOT_MIN_MS = 2600;
const BR_BOT_SHOT_MAX_MS = 3900;
const BR_BOT_VISIBILITY_TTL_MS = 1200;
const BR_BOT_SPEED = 3.2;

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
    y: v.y == null ? null : Number(v.y),
    taken: !!v.taken,
    opened: !!v.opened,
    item: v.item || null,
    items: Array.isArray(v.items)
      ? v.items.filter(item => item && !item.taken).map(item => ({
          id: item.id,
          item: item.item
        }))
      : undefined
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
  ownerId = null,
  y = null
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
    y,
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

function spawnDeathCrate(match, x, z, items, ownerId = null, y = null) {
  const id =
    "crate_" +
    Date.now().toString(36) +
    "_" +
    Math.random().toString(36).slice(2, 8);

  const cleanItems = [...new Set(
    (Array.isArray(items) ? items : [])
      .map(item => String(item || "").trim().slice(0, 40))
      .filter(Boolean)
  )].slice(0, 12).map((item, index) => ({
    id: `${id}_item_${index + 1}`,
    item,
    taken: false
  }));

  if (!cleanItems.length) return null;

  const crate = {
    id,
    type: "death_crate",
    x: Number(x) || 0,
    z: Number(z) || 0,
    y,
    taken: false,
    opened: false,
    items: cleanItems,
    ownerId
  };

  match.loot.set(id, crate);

  broadcast(match.players, {
    type: "br_loot_spawn",
    matchId: match.id,
    loot: publicLoot(new Map([[id, crate]]))[0]
  });

  return crate;
}

function brTakeCrateItem(ws, msg) {
  const match = ws.brMatch;

  if (!match || !ws.brAlive || !ws.brLanded) return;

  const lootId = String(msg.lootId || "").slice(0, 80);
  const itemId = String(msg.itemId || "").slice(0, 100);
  const crate = match.loot.get(lootId);

  if (
    !crate ||
    crate.type !== "death_crate" ||
    crate.taken ||
    !crate.opened
  ) {
    return;
  }

  if (
    distance2D(ws.brPosition, crate) >
    BR_PICKUP_DISTANCE + 1.5
  ) {
    send(ws, {
      type: "br_pickup_failed",
      lootId,
      message: "اقترب من الصندوق أولاً"
    });

    return;
  }

  const entry = (crate.items || []).find(
    item => item.id === itemId && !item.taken
  );

  if (!entry) {
    send(ws, {
      type: "br_pickup_failed",
      lootId,
      message: "العنصر غير متاح"
    });

    return;
  }

  entry.taken = true;

  const item = String(entry.item || "AR");

  if (item === "HEAL") {
    ws.brHP = Math.min(
      100,
      (Number(ws.brHP) || 0) + 35
    );

  } else if (item === "SHIELD") {
    ws.brShield = Math.min(
      100,
      (Number(ws.brShield) || 0) + 50
    );

  } else {
    ws.brWeapon = item;

    ws.brInventory = (ws.brInventory || []).filter(
      value => value === "HEAL" || value === "SHIELD"
    );

    ws.brInventory.push(item);
  }

  const remaining = (crate.items || []).filter(
    value => !value.taken
  );

  if (!remaining.length) {
    crate.taken = true;
  }

  send(ws, {
    type: "br_crate_item_taken",
    lootId,
    itemId,
    item,
    inventory: ws.brInventory || [],
    hp: ws.brHP,
    shield: ws.brShield,
    remaining: remaining.map(value => ({
      id: value.id,
      item: value.item
    })),
    empty: !remaining.length
  });

  broadcast(match.players, {
    type: "br_death_crate_state",
    lootId,
    opened: true,
    remaining: remaining.map(value => ({
      id: value.id,
      item: value.item
    })),
    empty: !remaining.length
  }, ws);
}

let queueTimer = null;
let queueSeconds = 0;

// أطوار الباتل رويال: سولو / دو / تريو
const BR_TEAM_SIZE = { solo: 1, duo: 2, trio: 3 };
const brModeOf = v => (BR_TEAM_SIZE[v] ? v : "solo");
const brTeamsAlive = list => new Set(list.map(p => p.brTeam)).size;
const brMates = (a, b) => a.brTeam === b.brTeam;

function brSendQueue() {
  const players = [...brQueue.values()];

  for (const ws of players) {
    send(ws, {
      type: "br_queue",
      players: players.filter(p => p.brMode === ws.brMode).length,
      mode: ws.brMode,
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

  loot.set("MO7_SPECIAL", {
    id: "MO7_SPECIAL",
    type: "special",
    x: BR_MAP.mo7Position.x,
    z: BR_MAP.mo7Position.z,
    y: 0,
    taken: false,
    item: "MO7"
  });

  return loot;
}

// إنشاء بوت باتل رويال
function makeBRBot(match, index, totalBots = BR_BOT_COUNT) {
  const angle = Math.random() * Math.PI * 2;
  const now = Date.now();

  const bot = {
    id: `bot_${match.id}_${index + 1}`,
    playerName: `BOT ${String(index + 1).padStart(2, "0")}`,
    look: null,
    readyState: WebSocket.OPEN,
    isBot: true,
    send() {},
    brMatch: match,
    brAlive: true,
    brLanded: true,
    brJumped: true,
    brHP: 100,
    brShield: 0,
    brKills: 0,
    brStreak: 0,
    brXP: 0,
    brInventory: [],
    brWeapon: "AR",
    brPosition: botSpawn(match),
    brRotation: Math.atan2(-Math.cos(angle), -Math.sin(angle)),
    brLastHitAt: 0,
    brTargetId: null,
    brAggroUntil: 0,
    brVisibleBy: new Map(),
    botThinkAt: now + 500 + index * 90,
    botShotAt: now + 2500 + index * 110,
    botWanderAt: now + 800 + index * 130,
    botWanderTarget: null,
    botStrafeSign: index % 2 ? 1 : -1
  };

  match.players.set(bot.id, bot);

  return bot;
}

// ===============================
// إنعاش، علامات، صندوق الإمداد، ترتيب النهاية
// ===============================
const BR_DOWN_HP = 50, BR_BLEED = 2, BR_REVIVE_MS = 4000, BR_REVIVE_DIST = 4, BR_SUPPLY_MS = Number(process.env.BR_SUPPLY_MS) || 45000;
const brStanding = (match, v) => [...match.players.values()].some(p => p !== v && p.brAlive && !p.brDowned && !p.isBot && brMates(p, v));

// يرجع true لو اللاعب وقع بدل ما يموت
function brTryDown(match, attacker, victim) {
  if ((BR_TEAM_SIZE[match.mode] || 1) < 2 || victim.brDowned || victim.brNoDown || !victim.brLanded || !brStanding(match, victim)) return false;
  victim.brDowned = true;
  victim.brDownedBy = attacker;
  victim.brHP = BR_DOWN_HP;
  victim.brShield = 0;
  victim.brReviver = null;
  broadcast(match.players, { type: "br_downed", id: victim.id, name: victim.playerName, hp: victim.brHP });
  return true;
}
function brFinishDowned(match, victim) {
  const by = victim.brDownedBy;
  victim.brDowned = false;
  victim.brNoDown = true;
  if (by && by.brAlive && by.brMatch === match) brEliminate(by, { victimId: victim.id, weapon: by.brWeapon || "AR" });
  else zoneKill(match, victim, "النزيف");
}
function brRevive(ws, msg) {
  const match = ws.brMatch;
  if (!match || match.finishing || !ws.brAlive || ws.brDowned) return;
  const target = match.players.get(String(msg.targetId || ""));
  if (!target || target === ws || !target.brDowned || !target.brAlive || !brMates(ws, target)) return;
  if (target.brReviver || !ws.brPosition || !target.brPosition || distance2D(ws.brPosition, target.brPosition) > BR_REVIVE_DIST) return;
  target.brReviver = ws;
  for (const p of [ws, target]) send(p, { type: "br_reviving", targetId: target.id, by: ws.id, ms: BR_REVIVE_MS });
  setTimeout(() => {
    if (target.brReviver !== ws || target.brMatch !== match) return;
    target.brReviver = null;
    const ok = !match.finishing && target.brAlive && target.brDowned && ws.brMatch === match && ws.brAlive && !ws.brDowned &&
      distance2D(ws.brPosition, target.brPosition) <= BR_REVIVE_DIST + 0.5;
    if (!ok) { for (const p of [ws, target]) send(p, { type: "br_revive_cancel" }); return; }
    target.brDowned = false;
    target.brHP = 35;
    broadcast(match.players, { type: "br_revived", id: target.id, hp: target.brHP, by: ws.playerName });
  }, BR_REVIVE_MS);
}
function brTeamTick(match) {
  for (const v of [...match.players.values()]) {
    if (match.finishing) return;
    if (!v.brAlive || !v.brDowned) continue;
    if (!brStanding(match, v)) { brFinishDowned(match, v); continue; }
    if (v.brReviver) continue;
    v.brHP -= BR_BLEED;
    if (v.brHP <= 0) brFinishDowned(match, v);
    else send(v, { type: "br_bleed", hp: v.brHP });
  }
}
function brSetPlace(match, victim) {
  const alive = [...match.players.values()].filter(p => p.brAlive);
  victim.brPlace = brTeamsAlive(alive) + (alive.some(p => brMates(p, victim)) ? 0 : 1);
  victim.brDowned = false;
  return victim.brPlace;
}
function brSupply(match) {
  if (match.supply || Date.now() - match.createdAt < BR_SUPPLY_MS) return;
  const z = match.zone;
  let x = 0, y = 0;
  for (let i = 0; i < 30; i++) {
    const a = Math.random() * Math.PI * 2, d = Math.random() * Math.min(z.r * 0.6, 110);
    x = Math.max(-200, Math.min(200, z.x + Math.cos(a) * d));
    y = Math.max(-200, Math.min(200, z.z + Math.sin(a) * d));
    if (!inHouse(x, y)) break;
  }
  match.supply = { x, z: y };
  ["SNIPER", "bigshield", "medkit"].forEach((item, i) => spawnDroppedLoot(match, x + (i - 1) * 1.4, y, item));
  broadcast(match.players, { type: "br_supply", x, z: y });
}
// دم العربيات وتفجيرها (لكل ماتش أو غرفة)
const CAR_HP = 600, CAR_RESPAWN_MS = 45000;
function carHit(ws, msg) {
  const match = ws.brMatch && ws.brAlive && !ws.brDowned ? ws.brMatch : null;
  const scope = match || (!ws.brMatch && ws.room);
  const i = Number(msg.i), now = Date.now();
  if (!scope || !Number.isInteger(i) || i < 0 || i > 60 || now - (ws.lastCarHit || 0) < 60) return;
  ws.lastCarHit = now;
  scope.carHp = scope.carHp || new Map();
  const old = scope.carHp.has(i) ? scope.carHp.get(i) : CAR_HP;
  if (old <= 0) return;
  const hp = old - Math.max(1, Math.min(60, Number(msg.dmg) || 10));
  scope.carHp.set(i, hp);
  broadcast(scope.players, { type: "car_state", i, hp: Math.max(0, hp), by: ws.id });
  if (hp > 0) return;
  if (match) {
    const at = { x: Number(msg.x), z: Number(msg.z) };
    if (!Number.isFinite(at.x) || !Number.isFinite(at.z)) return;
    for (const p of [...match.players.values()]) {
      if (p === ws || !p.brAlive || !p.brPosition) continue;
      const d = distance2D(p.brPosition, at);
      for (let n = d < 4 ? 4 : d < 7 ? 1 : 0; n > 0 && p.brAlive && !p.brDowned; n--) damageBRPlayer(ws, p, 35, "CAR");
    }
  } else {
    setTimeout(() => { scope.carHp.delete(i); broadcast(scope.players, { type: "car_state", i, reset: true }); }, CAR_RESPAWN_MS);
  }
}
function carSync(ws) {
  const scope = ws.room;
  if (!scope || !scope.carHp) return;
  for (const [i, hp] of scope.carHp) send(ws, { type: "car_state", i, hp: Math.max(0, hp), sync: true });
}
// علامة "تعالى هنا" / "في عدو"
function quickPing(ws, msg) {
  const x = Number(msg.x), y = Number(msg.y), z = Number(msg.z), now = Date.now();
  if (![x, y, z].every(Number.isFinite) || now - (ws.lastPing || 0) < 1200) return;
  const kind = msg.kind === "enemy" ? "enemy" : "come";
  let targets = [];
  if (ws.brMatch && ws.brAlive) targets = [...ws.brMatch.players.values()].filter(p => p === ws || (!p.isBot && brMates(ws, p)));
  else if (ws.room) targets = [...ws.room.players.values()];
  if (!targets.length) return;
  ws.lastPing = now;
  for (const p of targets) send(p, { type: "quick_ping", kind, x, y, z, from: ws.id, name: ws.playerName });
}

function damageBRPlayer(attacker, victim, damage, weapon) {
  if (!victim || !victim.brAlive || brMates(attacker, victim)) return;

  let remaining = Math.max(
    1,
    Math.min(35, Number(damage) || 12)
  );

  const shieldDamage = Math.min(
    Number(victim.brShield) || 0,
    remaining
  );

  victim.brShield = Math.max(
    0,
    (Number(victim.brShield) || 0) - shieldDamage
  );

  remaining -= shieldDamage;

  victim.brHP = Math.max(
    0,
    (Number(victim.brHP) || 100) - remaining
  );

  send(victim, {
    type: "mp_hit",
    from: attacker.id,
    targetId: victim.id,
    weapon: String(weapon || "AR").slice(0, 48),
    dmg: Math.max(1, Math.min(35, Number(damage) || 12)),
    hp: victim.brHP,
    shield: victim.brShield
  });

  if (victim.brHP <= 0) {
    brEliminate(attacker, {
      victimId: victim.id,
      weapon: weapon || "AR"
    });
  }
}

function updateBRBots(match) {
  if (
    !matches.has(match.id) ||
    match.finishing ||
    match.phase !== "active"
  ) {
    return;
  }

  const now = Date.now();

  const humans = [...match.players.values()].filter(
    p =>
      !p.isBot &&
      p.brAlive &&
      p.brLanded &&
      p.brPosition
  );

  for (const bot of match.players.values()) {
    if (!bot.isBot || !bot.brAlive) continue;

    let target = null;
    let best = Infinity;

    for (const human of humans) {
      if (brMates(human, bot)) continue;

      const d = distance2D(
        bot.brPosition,
        human.brPosition
      );

      const visibleAt = bot.brVisibleBy
        ? bot.brVisibleBy.get(human.id)
        : 0;

      const seesBot =
        !!visibleAt &&
        now - visibleAt <= BR_BOT_VISIBILITY_TTL_MS;

      const dx =
        human.brPosition.x - bot.brPosition.x;

      const dz =
        human.brPosition.z - bot.brPosition.z;

      const facing = Math.hypot(dx, dz) || 1;

      const fx = -Math.sin(bot.brRotation || 0);
      const fz = -Math.cos(bot.brRotation || 0);

      const inFov =
        ((fx * dx + fz * dz) / facing) >=
        BR_BOT_FOV_COS;

      const retaliating =
        bot.brTargetId === human.id &&
        now < bot.brAggroUntil;

      if (
        d <= BR_BOT_SIGHT &&
        seesBot &&
        (inFov || retaliating)
      ) {
        if (retaliating) {
          target = human;
          best = d;
          break;
        }

        if (d < best) {
          best = d;
          target = human;
        }
      }
    }

    if (bot.brDowned) continue;
    if (now < bot.botThinkAt) continue;

    bot.botThinkAt =
      now + 320 + Math.random() * 240;

    let dx = 0;
    let dz = 0;
    let moving = false;

    if (target) {
      dx =
        target.brPosition.x -
        bot.brPosition.x;

      dz =
        target.brPosition.z -
        bot.brPosition.z;

      const dist = Math.hypot(dx, dz) || 1;

      if (dist > 13) {
        dx /= dist;
        dz /= dist;
        moving = true;

      } else {
        const sx =
          -dz / dist *
          bot.botStrafeSign *
          0.28;

        const sz =
          dx / dist *
          bot.botStrafeSign *
          0.28;

        dx = sx;
        dz = sz;
        moving = true;
      }

      bot.brRotation = Math.atan2(-dx, -dz);

    } else {
      if (
        !bot.botWanderTarget ||
        now >= bot.botWanderAt ||
        distance2D(
          bot.brPosition,
          bot.botWanderTarget
        ) < 4
      ) {
        const a = Math.random() * Math.PI * 2;
        const r = 12 + Math.random() * 25;

        bot.botWanderTarget = {
          x: Math.max(
            -232,
            Math.min(
              232,
              bot.brPosition.x + Math.cos(a) * r
            )
          ),

          z: Math.max(
            -232,
            Math.min(
              232,
              bot.brPosition.z + Math.sin(a) * r
            )
          )
        };

        bot.botWanderAt =
          now + 4500 + Math.random() * 4500;
      }

      dx =
        bot.botWanderTarget.x -
        bot.brPosition.x;

      dz =
        bot.botWanderTarget.z -
        bot.brPosition.z;

      const dist = Math.hypot(dx, dz) || 1;

      if (dist > 1.2) {
        dx /= dist;
        dz /= dist;
        moving = true;
        bot.brRotation = Math.atan2(-dx, -dz);
      }
    }

    // بوت في فريقك يمشي وراك
    const leader = humans.find(h => brMates(h, bot));
    if (leader && !target) {
      const lx = leader.brPosition.x - bot.brPosition.x;
      const lz = leader.brPosition.z - bot.brPosition.z;
      const ld = Math.hypot(lx, lz);
      if (ld > 7) {
        dx = lx / ld; dz = lz / ld; moving = true;
        bot.brRotation = Math.atan2(-dx, -dz);
      } else moving = false;
    }

    const outside = distance2D(bot.brPosition, match.zone) > match.zone.r - 6;
    if (outside && !target) {
      const zx = match.zone.x - bot.brPosition.x;
      const zz = match.zone.z - bot.brPosition.z;
      const zl = Math.hypot(zx, zz) || 1;
      dx = zx / zl;
      dz = zz / zl;
      moving = true;
      bot.brRotation = Math.atan2(-dx, -dz);
    }

    const step =
      BR_BOT_SPEED *
      (BR_BOT_TICK_MS / 1000) *
      (target ? 1 : 0.72);

    if (moving && inHouse(bot.brPosition.x + dx * step, bot.brPosition.z + dz * step)) {
      // يلف حول البيت بدل ما يقف عنده
      const turn = [[-dz, dx], [dz, -dx]].find(([ax, az]) =>
        !inHouse(bot.brPosition.x + ax * step, bot.brPosition.z + az * step));
      if (turn) [dx, dz] = turn;
      else moving = false;
      bot.botWanderTarget = null;
    }

    if (moving) {
      bot.brPosition.x = Math.max(
        -235,
        Math.min(
          235,
          bot.brPosition.x + dx * step
        )
      );

      bot.brPosition.z = Math.max(
        -235,
        Math.min(
          235,
          bot.brPosition.z + dz * step
        )
      );
    }

    broadcast(match.players, {
      type: "br_state",
      id: bot.id,
      from: bot.id,
      position: {
        x: bot.brPosition.x,
        y: 0,
        z: bot.brPosition.z
      },
      rotation: bot.brRotation,
      animation: moving ? "walk" : "idle",
      landed: true
    });

    if (
      target &&
      best <= 27 &&
      now >= bot.botShotAt
    ) {
      bot.botShotAt =
        now +
        BR_BOT_SHOT_MIN_MS +
        Math.random() *
        (
          BR_BOT_SHOT_MAX_MS -
          BR_BOT_SHOT_MIN_MS
        );

      const tx =
        target.brPosition.x -
        bot.brPosition.x;

      const tz =
        target.brPosition.z -
        bot.brPosition.z;

      const len = Math.hypot(tx, tz) || 1;

      broadcast(match.players, {
        type: "mp_shoot",
        from: bot.id,
        fromPos: [
          bot.brPosition.x,
          1.25,
          bot.brPosition.z
        ],
        dir: [
          tx / len,
          0,
          tz / len
        ],
        len: Math.min(best, 27),
        color: [1, 0.72, 0.38]
      });

      damageBRPlayer(
        bot,
        target,
        BR_BOT_DAMAGE_MIN +
          Math.floor(
            Math.random() *
            (
              BR_BOT_DAMAGE_MAX -
              BR_BOT_DAMAGE_MIN +
              1
            )
          ),
        "AR"
      );
    }
  }
}

function startBattleRoyale() {
  const everyone = [...brQueue.values()]
    .filter(
      ws => ws.readyState === WebSocket.OPEN
    )
    .slice(0, MAX_PLAYERS);

  brQueue.clear();
  queueSeconds = 0;

  for (const ws of everyone) {
    ws.brQueued = false;
  }

  brSendQueue();

  // ماتش منفصل لكل طور
  for (const mode of Object.keys(BR_TEAM_SIZE)) {
    const players = everyone.filter(ws => brModeOf(ws.brMode) === mode);
    if (players.length >= BR_MIN_PLAYERS) startBRMatch(players, mode);
  }
}

function startBRMatch(players, mode) {
  matchCounter++;

  const id =
    "BR-" +
    Date.now() +
    "-" +
    matchCounter;

  const match = {
    id,
    phase: "bus",
    mode,
    players: new Map(),
    loot: createLoot(),
    createdAt: Date.now(),
    phaseStartedAt: Date.now(),
    timer: null,
    winner: null,
    chestsSeeded: false,
    worldSeed: newSeed(),
    zone: newZone()
  };

  const busAngle = Math.random() * Math.PI * 2;
  const bx = Math.round(Math.cos(busAngle) * 215);
  const bz = Math.round(Math.sin(busAngle) * 215);
  const mapData = { bus: { start: { x: -bx, z: -bz }, end: { x: bx, z: bz } } };

  matches.set(id, match);
  lootMatches.set(id, match.loot);

  players.forEach(ws => {
    ws.brMatch = match;
    ws.brAlive = true;
    ws.brLanded = false;
    ws.brJumped = false;
    ws.brDowned = false;
    ws.brNoDown = false;
    ws.brReviver = null;
    ws.brPlace = 0;

    ws.brHP = 100;
    ws.brShield = 0;

    ws.brKills = 0;
    ws.brStreak = 0;
    ws.brXP = 0;

    ws.brInventory = [];
    ws.brClientInventory = [];
    ws.brWeapon = "";

    ws.brPosition = {
      x: 0,
      y: 0,
      z: 0
    };

    ws.brRotation = 0;
    ws.brLastHitAt = 0;
    ws.brClientVisibleBots = new Set();
    ws.brVisibilityAt = 0;

    match.players.set(ws.id, ws);
  });

  const botsNeeded = Math.max(
    0,
    MAX_PLAYERS - players.length
  );

  for (let i = 0; i < botsNeeded; i++) {
    makeBRBot(match, i, botsNeeded);
  }

  assignTeams([...match.players.values()], BR_TEAM_SIZE[mode]);
  for (const p of match.players.values()) p.brGroup = null;
  match.teamCount = brTeamsAlive([...match.players.values()]);
  // زميل الفريق يبدأ جنب زميله
  for (const p of match.players.values()) {
    if (!p.isBot) continue;
    const mate = [...match.players.values()].find(q => q !== p && brMates(p, q));
    if (mate && mate.isBot) p.brPosition = { x: mate.brPosition.x + 3, y: 0, z: mate.brPosition.z + 3 };
  }

  const roster = [...match.players.values()].map(ws => ({
    ...info(ws),
    alive: true,
    landed: !!ws.brLanded
  }));

  for (const ws of players) {
    send(ws, {
      type: "br_match_found",
      matchId: id,
      mode,
      team: ws.brTeam,
      map: BR_MAP,
      mapData,
      worldSeed: match.worldSeed,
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

  match.botTimer = setInterval(
    () => updateBRBots(match),
    BR_BOT_TICK_MS
  );
}

function updateBattleRoyale(match) {
  if (
    !matches.has(match.id) ||
    match.finishing
  ) {
    return;
  }

  updateZone(match);
  if (match.finishing) return;
  brTeamTick(match);
  if (match.finishing) return;
  brSupply(match);

  const alive = [...match.players.values()]
    .filter(ws => ws.brAlive);

  if (
    (match.players.size >= 2 && brTeamsAlive(alive) <= 1) ||
    (match.players.size === 1 && alive.length === 0)
  ) {
    scheduleBattleRoyaleFinish(
      match,
      alive[0] || null
    );
  }
}

function scheduleBattleRoyaleFinish(match, winner) {
  if (
    !matches.has(match.id) ||
    match.finishing
  ) {
    return;
  }

  match.finishing = true;
  match.phase = "finishing";

  if (match.timer) {
    clearInterval(match.timer);
  }

  match.finishTimer = setTimeout(() => {
    finishBattleRoyale(match, winner);
  }, 6500);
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

  if (match.botTimer) {
    clearInterval(match.botTimer);
  }

  if (match.finishTimer) {
    clearTimeout(match.finishTimer);
  }

  match.phase = "ended";
  match.winner = winner ? winner.id : null;

  for (const ws of match.players.values()) {
    const won = !!winner && brMates(winner, ws);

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
      place: won ? 1 : (ws.brPlace || 2),
      teams: match.teamCount,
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
      y: Number.isFinite(Number(msg.y))
        ? Number(msg.y)
        : 0,
      z: Math.max(-2000, Math.min(2000, z))
    };
  }

  if (
    Array.isArray(msg.chests) &&
    !match.chestsSeeded
  ) {
    const supplied = msg.chests
      .slice(0, 600)
      .filter(
        c =>
          c &&
          typeof c.id === "string" &&
          Number.isFinite(Number(c.x)) &&
          Number.isFinite(Number(c.z)) &&
          Math.abs(Number(c.x)) <= 260 &&
          Math.abs(Number(c.z)) <= 260
      );

    for (const c of supplied) {
      const id = c.id.slice(0, 60);

      if (!/^chest_[a-zA-Z0-9_-]{1,48}$/.test(id)) {
        continue;
      }

      match.loot.set(id, {
        id,
        type: "chest",
        x: Number(c.x),
        y: Number(c.y) || 0,
        z: Number(c.z),
        taken: false,
        item: null
      });
    }

    match.chestsSeeded = true;
    syncLoot(match);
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
    match.finishing ||
    !ws.brAlive ||
    ws.brDowned ||
    !ws.brLanded
  ) {
    return;
  }

  const targetId = String(msg.targetId || "");

  const victim = match.players.get(targetId);

  if (
    !victim ||
    victim === ws ||
    !victim.brAlive ||
    brMates(ws, victim)
  ) {
    return;
  }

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

  const shotDir = msg.shotDir || null;

  const weaponName = String(
    msg.weapon || ws.brWeapon || ""
  ).toUpperCase();

  if (
    shotDir &&
    Number.isFinite(Number(shotDir[0])) &&
    Number.isFinite(Number(shotDir[2]))
  ) {
    const sx = Number(shotDir[0]);
    const sz = Number(shotDir[2]);

    const sl = Math.hypot(sx, sz) || 1;

    const dx =
      Number(victim.brPosition.x) -
      Number(ws.brPosition.x);

    const dz =
      Number(victim.brPosition.z) -
      Number(ws.brPosition.z);

    const dl = Math.hypot(dx, dz) || 1;

    const aim =
      (sx * dx + sz * dz) /
      (sl * dl);

    if (aim < 0.82) return;

  } else if (
    !weaponName.includes("GRENADE") &&
    !weaponName.includes("EXPLOSIVE")
  ) {
    return;
  }

  ws.brLastHitAt = now;

  if (victim.isBot) {
    victim.brTargetId = ws.id;
    victim.brAggroUntil = now + 12000;
  }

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
    (Number(victim.brShield) || 0) - shieldDamage
  );

  remaining -= shieldDamage;

  victim.brHP = Math.max(
    0,
    (Number(victim.brHP) || 100) - remaining
  );

  send(victim, {
    type: "mp_hit",
    from: ws.id,
    targetId: victim.id,
    weapon: String(
      msg.weapon || ws.brWeapon || "unknown"
    ).slice(0, 48),
    dmg: damage,
    hp: victim.brHP,
    shield: victim.brShield,
    headshot: !!msg.headshot,
    fromPosition: ws.brPosition
      ? { ...ws.brPosition }
      : null
  });

  if (victim.brHP <= 0) {
    brEliminate(ws, {
      victimId: victim.id,
      weapon: String(
        msg.weapon || ws.brWeapon || "unknown"
      ).slice(0, 48),
      headshot: !!msg.headshot
    });
  }
}

function brPickup(ws, msg) {
  const match = ws.brMatch;

  if (
    ws.brDowned ||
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

  if (loot.type === "death_crate") {
    loot.opened = true;

    send(ws, {
      type: "br_death_crate_opened",
      lootId,
      items: (loot.items || [])
        .filter(item => !item.taken)
        .map(item => ({
          id: item.id,
          item: item.item
        }))
    });

    broadcast(match.players, {
      type: "br_death_crate_state",
      lootId,
      opened: true
    }, ws);

    return;
  }

  if (loot.type === "chest") {
    loot.taken = true;

    const item = BR_WEAPONS[
      Math.floor(
        Math.random() * BR_WEAPONS.length
      )
    ];

    const drop = spawnDroppedLoot(
      match,
      loot.x + 1.1,
      loot.z + 0.6,
      item,
      null,
      loot.y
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
    !victim.brAlive ||
    brMates(ws, victim)
  ) {
    return;
  }

  if (brTryDown(match, ws, victim)) return;

  victim.brAlive = false;
  victim.brStreak = 0;

  const dropped = [
    victim.brWeapon,
    ...(victim.brInventory || []),
    ...(victim.brClientInventory || [])
  ].filter(Boolean);

  if (
    victim.brLanded &&
    victim.brPosition
  ) {
    spawnDeathCrate(
      match,
      victim.brPosition.x,
      victim.brPosition.z,
      dropped,
      victim.id,
      victim.isBot ? null : victim.brPosition.y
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
    victimName: victim.playerName,
    kills: ws.brKills,
    streak: ws.brStreak,
    xp: ws.brXP,
    headshot: !!msg.headshot
  });

  send(victim, {
    type: "br_eliminated",
    killer: info(ws),
    killerId: ws.id,
    weapon: String(
      msg.weapon || ws.brWeapon || "unknown"
    ).slice(0, 48),
    weaponName: String(
      msg.weapon || ws.brWeapon || "unknown"
    ).slice(0, 48),
    headshot: !!msg.headshot,
    kills: victim.brKills || 0,
    place: brSetPlace(match, victim),
    teams: match.teamCount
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

  const humansAlive = alive.filter(
    p => !p.isBot
  );

  if (humansAlive.length === 0) {
    scheduleBattleRoyaleFinish(match, null);

  } else if (brTeamsAlive(alive) <= 1) {
    scheduleBattleRoyaleFinish(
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

  const humansRemaining = [...match.players.values()]
    .some(p => !p.isBot);

  if (!humansRemaining) {
    clearInterval(match.timer);

    if (match.botTimer) {
      clearInterval(match.botTimer);
    }

    if (match.finishTimer) {
      clearTimeout(match.finishTimer);
    }

    matches.delete(match.id);
    lootMatches.delete(match.id);

  } else if (brTeamsAlive(alive) <= 1) {
    scheduleBattleRoyaleFinish(
      match,
      alive[0] || null
    );
  }
}


// ===============================
// الحسابات والمجموعات (Party)
// الهوية بتتأكد من توكن Firebase على السيرفر، من غير أي Service Account
// ===============================
const crypto = require("crypto");
const https = require("https");
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "mo7-5f4e8";
const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || "https://mo7-5f4e8-default-rtdb.firebaseio.com").replace(/\/$/, "");
const FIREBASE_CERTS_URL = process.env.FIREBASE_CERTS_URL ||
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";
const PARTY_MAX = 3;
const INVITE_TTL_MS = 60000;
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS) || 25000;

function getJSON(url) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https:") ? https : http;
    const req = lib.get(url, res => {
      let body = "";
      res.on("data", d => { body += d; });
      res.on("end", () => {
        if (res.statusCode !== 200) return reject(new Error("HTTP " + res.statusCode));
        try { resolve({ data: JSON.parse(body), headers: res.headers }); } catch (e) { reject(e); }
      });
    });
    req.setTimeout(10000, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

let certCache = { keys: null, until: 0 };
async function verifyIdToken(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new Error("bad token");
  const decode = v => JSON.parse(Buffer.from(v, "base64url").toString("utf8"));
  const header = decode(parts[0]);
  const body = decode(parts[1]);
  if (header.alg !== "RS256") throw new Error("bad alg");
  if (!certCache.keys || Date.now() > certCache.until || !certCache.keys[header.kid]) {
    const r = await getJSON(FIREBASE_CERTS_URL);
    const age = /max-age=(\d+)/.exec(r.headers["cache-control"] || "");
    certCache = { keys: r.data, until: Date.now() + (age ? Number(age[1]) : 3600) * 1000 };
  }
  const key = certCache.keys[header.kid];
  if (!key) throw new Error("unknown key");
  const ok = crypto.verify("RSA-SHA256", Buffer.from(parts[0] + "." + parts[1]), key, Buffer.from(parts[2], "base64url"));
  const now = Math.floor(Date.now() / 1000);
  if (!ok || body.aud !== FIREBASE_PROJECT_ID ||
      body.iss !== "https://securetoken.google.com/" + FIREBASE_PROJECT_ID ||
      !body.sub || body.exp < now || body.iat > now + 300) {
    throw new Error("invalid token");
  }
  return body.sub;
}

// القراءة من قاعدة البيانات بتوكن اللاعب نفسه، فقواعد الأمان هي اللي بتحكم
async function dbGet(path, token) {
  return (await getJSON(`${FIREBASE_DB_URL}/${path}.json?auth=${encodeURIComponent(token)}`)).data;
}

async function authSocket(ws, token) {
  const uid = await verifyIdToken(token);
  const username = await dbGet(`users/${uid}/username`, token);
  if (!username) throw new Error("no profile");
  ws.uid = uid;
  ws.username = String(username).slice(0, 16);
  ws.token = token;
}

const online = new Map();      // uid -> سوكيت الأصدقاء
const gameSockets = new Map(); // uid -> Set من سوكيتات اللعب
const partyOf = new Map();     // uid -> party
const invites = new Map();     // "from>to" -> وقت الانتهاء
let partyCounter = 0;

const partySize = uid => (partyOf.get(uid) ? partyOf.get(uid).members.size : 0);
const inParty = ws => !!ws.uid && partySize(ws.uid) > 1;
const busyInGame = uid => [...(gameSockets.get(uid) || [])].some(g => g.room || g.brMatch || g.brQueued);

function sendUid(uid, data) {
  const s = online.get(uid);
  if (s) send(s, data);
}

function partyState(party) {
  return {
    type: "party_state",
    leader: party.leader,
    members: [...party.members.values()].map(m => ({
      uid: m.uid, name: m.name, look: m.look, online: online.has(m.uid)
    }))
  };
}

function pushParty(party, note) {
  const state = partyState(party);
  for (const uid of party.members.keys()) {
    sendUid(uid, state);
    if (note) sendUid(uid, { type: "party_note", text: note });
  }
}

function newParty(sock) {
  const party = { id: "P" + (++partyCounter), leader: sock.uid, members: new Map(), pending: null };
  addMember(party, sock);
  return party;
}

function addMember(party, sock) {
  party.members.set(sock.uid, { uid: sock.uid, name: sock.username, look: sock.look || null, timer: null });
  partyOf.set(sock.uid, party);
}

function removeFromParty(uid, note) {
  const party = partyOf.get(uid);
  if (!party) return;
  const member = party.members.get(uid);
  clearTimeout(member.timer);
  cancelPartyQueue(party, "تغيرت المجموعة، ابدأ البحث من جديد");
  party.members.delete(uid);
  partyOf.delete(uid);
  sendUid(uid, { type: "party_state", leader: null, members: [] });

  if (party.members.size <= 1) {
    for (const other of party.members.keys()) {
      partyOf.delete(other);
      sendUid(other, { type: "party_state", leader: null, members: [] });
      if (note) sendUid(other, { type: "party_note", text: note });
    }
    return;
  }
  if (party.leader === uid) party.leader = party.members.keys().next().value;
  pushParty(party, note);
}

// بدء الباتل رويال للمجموعة: الكل لازم يوصل قبل ما يدخلوا الطابور مع بعض
function cancelPartyQueue(party, message) {
  const pending = party.pending;
  const queued = [...brQueue.values()].filter(g => g.brGroup === party.id);
  if (pending) {
    clearTimeout(pending.timer);
    party.pending = null;
  }
  const targets = new Set([...(pending ? pending.sockets.values() : []), ...queued]);
  for (const g of queued) removeFromQueue(g);
  for (const g of targets) g.brGroup = null;
  if (!pending && !queued.length) return;
  for (const uid of party.members.keys()) sendUid(uid, { type: "br_party_cancel", message });
}

function cancelGroupOf(ws) {
  const party = ws.uid && partyOf.get(ws.uid);
  if (party && party.id === ws.brGroup && !ws.brMatch) cancelPartyQueue(party, "تم إلغاء البحث");
}

function brPartyJoin(ws) {
  const party = partyOf.get(ws.uid);
  const mode = ws.brMode;
  const fail = message => send(ws, { type: "br_error", message });

  if (!party.pending) {
    if (party.leader !== ws.uid) return fail("قائد المجموعة بس هو اللي يبدأ البحث");
    if (party.members.size > BR_TEAM_SIZE[mode]) {
      return fail(mode === "solo"
        ? "السولو لوحدك بس. اخرج من المجموعة أو اختار دو أو تريو"
        : "عدد المجموعة أكبر من حجم الفريق في الطور ده");
    }
    const away = [...party.members.keys()].find(uid => !online.has(uid));
    if (away) return fail("في لاعب في المجموعة مش متصل");
    party.pending = {
      mode,
      sockets: new Map(),
      timer: setTimeout(() => cancelPartyQueue(party, "لاعب في المجموعة مادخلش الطابور في الوقت"), 15000)
    };
    for (const uid of party.members.keys()) {
      if (uid !== ws.uid) sendUid(uid, { type: "br_party_go", mode });
    }
  }

  if (mode !== party.pending.mode) return;
  ws.brGroup = party.id;
  party.pending.sockets.set(ws.uid, ws);
  if (party.pending.sockets.size < party.members.size) {
    send(ws, { type: "br_queue_joined", message: "في انتظار باقي المجموعة" });
    return;
  }

  const group = [...party.pending.sockets.values()];
  clearTimeout(party.pending.timer);
  party.pending = null;
  if (brQueue.size + group.length > MAX_PLAYERS) {
    for (const g of group) send(g, { type: "br_error", message: "طابور باتل رويال ممتلئ، حاول بعد قليل" });
    return;
  }
  for (const g of group) {
    g.brGroup = party.id;
    brJoin(g);
  }
}

// الفرق: المجموعات الأول (ماتتقسمش)، بعدين اللاعبين لوحدهم، بعدين البوتات
function assignTeams(players, size) {
  const groups = new Map();
  const singles = [];
  for (const p of players) {
    if (p.brGroup) {
      if (!groups.has(p.brGroup)) groups.set(p.brGroup, []);
      groups.get(p.brGroup).push(p);
    } else singles.push([p]);
  }
  const bins = [];
  for (const unit of [...[...groups.values()].sort((a, b) => b.length - a.length), ...singles]) {
    let i = bins.findIndex(n => n + unit.length <= size);
    if (i < 0) i = bins.push(0) - 1;
    bins[i] += unit.length;
    for (const p of unit) p.brTeam = i;
  }
}

async function socialMessage(ws, msg) {
  if (msg.type === "acc_social") {
    await authSocket(ws, msg.token);
    ws.social = true;
    ws.look = msg.look || null;
    const previous = online.get(ws.uid);
    if (previous && previous !== ws) {
      send(previous, { type: "session_replaced" });
      previous.social = false;
    }
    online.set(ws.uid, ws);
    send(ws, { type: "acc_ok" });
    const party = partyOf.get(ws.uid);
    if (party) {
      const me = party.members.get(ws.uid);
      clearTimeout(me.timer);
      me.look = ws.look;
      me.name = ws.username;
      pushParty(party);
    } else send(ws, { type: "party_state", leader: null, members: [] });
    return;
  }

  if (!ws.social || !ws.uid) return;
  const me = ws.uid;
  const party = partyOf.get(me);
  const note = text => send(ws, { type: "party_note", text });

  if (msg.type === "party_token") {
    if (await verifyIdToken(msg.token) === me) ws.token = msg.token;
    return;
  }

  if (msg.type === "party_look") {
    ws.look = msg.look || null;
    if (party) { party.members.get(me).look = ws.look; pushParty(party); }
    return;
  }

  if (msg.type === "party_invite") {
    const to = String(msg.to || "");
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(to) || to === me) return;
    if (party && party.leader !== me) return note("قائد المجموعة بس هو اللي يدعو");
    if (partySize(me) >= PARTY_MAX) return note("المجموعة كاملة");
    if (party && party.members.has(to)) return note("اللاعب ده معاك بالفعل");
    if (msg.token && await verifyIdToken(msg.token) === me) ws.token = msg.token;
    if (await dbGet(`friends/${me}/${to}`, ws.token) !== true) return note("تقدر تدعو أصدقاءك بس");
    if (!online.has(to)) return note("صاحبك مش متصل دلوقتي");
    invites.set(me + ">" + to, Date.now() + INVITE_TTL_MS);
    sendUid(to, { type: "party_invite", from: me, fromName: ws.username });
    return note("اتبعتت الدعوة");
  }

  if (msg.type === "party_accept" || msg.type === "party_decline") {
    const from = String(msg.from || "");
    const expires = invites.get(from + ">" + me);
    invites.delete(from + ">" + me);
    if (msg.type === "party_decline") {
      if (expires) sendUid(from, { type: "party_note", text: ws.username + " رفض الدعوة" });
      return;
    }
    const host = online.get(from);
    if (!expires || expires < Date.now() || !host) return note("الدعوة انتهت");
    if (busyInGame(me)) return note("اخرج من الماتش أو الغرفة الأول");
    let target = partyOf.get(from);
    if (target && target.leader !== from) return note("الدعوة انتهت");
    if (target && target === partyOf.get(me)) return;
    if (target && target.members.size >= PARTY_MAX) return note("المجموعة كاملة");
    // لاعب واحد = مجموعة واحدة بس
    if (partyOf.has(me)) removeFromParty(me, ws.username + " خرج من المجموعة");
    target = partyOf.get(from) || newParty(host);
    cancelPartyQueue(target, "المجموعة اتغيرت، ابدأ البحث من جديد");
    addMember(target, ws);
    pushParty(target, ws.username + " انضم للمجموعة");
    return;
  }

  if (msg.type === "party_leave") {
    removeFromParty(me, ws.username + " خرج من المجموعة");
    return;
  }

  if (msg.type === "party_kick") {
    const uid = String(msg.uid || "");
    if (!party || party.leader !== me || uid === me || !party.members.has(uid)) return note("مش مسموح");
    sendUid(uid, { type: "party_note", text: "قائد المجموعة أخرجك" });
    removeFromParty(uid, party.members.get(uid).name + " اتشال من المجموعة");
    return;
  }

  if (msg.type === "acc_logout") {
    removeFromParty(me, ws.username + " خرج من المجموعة");
    online.delete(me);
    ws.social = false;
    ws.uid = null;
  }
}

function socialClose(ws) {
  if (!ws.uid) return;
  const uid = ws.uid;
  if (ws.social) {
    if (online.get(uid) !== ws) return;
    online.delete(uid);
    const party = partyOf.get(uid);
    if (!party) return;
    // مهلة لإعادة الاتصال قبل ما يتشال من المجموعة
    cancelPartyQueue(party, "لاعب انقطع اتصاله");
    const member = party.members.get(uid);
    clearTimeout(member.timer);
    member.timer = setTimeout(() => removeFromParty(uid, member.name + " انقطع اتصاله"), RECONNECT_GRACE_MS);
    pushParty(party, member.name + " انقطع اتصاله، في انتظار رجوعه");
    return;
  }
  const set = gameSockets.get(uid);
  if (set) {
    set.delete(ws);
    if (!set.size) gameSockets.delete(uid);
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

  ws.chain = null;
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

    const type = String(msg.type || "");
    const isAsync = type.startsWith("acc_") || type.startsWith("party_");
    if (!isAsync && !ws.chain) return handle(msg);
    const run = (ws.chain || Promise.resolve()).then(async () => {
      if (type === "acc_game") {
        await authSocket(ws, msg.token);
        if (!gameSockets.has(ws.uid)) gameSockets.set(ws.uid, new Set());
        gameSockets.get(ws.uid).add(ws);
      } else if (isAsync) await socialMessage(ws, msg);
      else handle(msg);
    }).catch(err => {
      console.log("account error:", err.message);
      send(ws, { type: "acc_error", message: "تعذر التحقق من الحساب" });
    }).then(() => { if (ws.chain === run) ws.chain = null; });
    ws.chain = run;
  });

  function handle(msg) {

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
      if (inParty(ws)) {
        return send(ws, {
          type: "error",
          code: "party_block",
          message: "لا يمكنك دخول روم مخصص وأنت في مجموعة. يجب إخراج صديقك من اللوبي أولاً."
        });
      }

      if (ws.brMatch || ws.brQueued) {
        brLeave(ws);
      }

      leave(ws);

      ws.playerName = cleanName(ws.username || msg.name);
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
        worldSeed: room.worldSeed,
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

    if (msg.type === "br_join") {
      ws.playerName = cleanName(
        msg.name || ws.playerName
      );

      ws.look = msg.look || ws.look;

      if (ws.username) ws.playerName = ws.username;
      ws.brMode = brModeOf(msg.mode);
      if (inParty(ws) && !ws.brMatch) return brPartyJoin(ws);
      ws.brGroup = null;
      brJoin(ws);

      return;
    }

    if (msg.type === "br_leave") {
      cancelGroupOf(ws);
      brLeave(ws);
      return;
    }

    if (msg.type === "br_jump") {
      brJump(ws);
      return;
    }

    if (msg.type === "car_hit") {
      carHit(ws, msg);
      return;
    }

    if (msg.type === "car_sync") {
      carSync(ws);
      return;
    }

    if (msg.type === "br_revive") {
      brRevive(ws, msg);
      return;
    }

    if (msg.type === "quick_ping") {
      quickPing(ws, msg);
      return;
    }

    if (msg.type === "br_zone_death") {
      const match = ws.brMatch;
      if (match && distance2D(ws.brPosition, match.zone) > match.zone.r - 2) zoneKill(match, ws);
      return;
    }

    if (msg.type === "br_land") {
      brLand(ws, msg);
      return;
    }

    if (
      msg.type === "mp_hit" &&
      ws.brMatch
    ) {
      brDamage(ws, msg);
      return;
    }

    if (
      msg.type === "mp_ko" &&
      ws.brMatch
    ) {
      return;
    }

    if (msg.type === "br_pickup") {
      brPickup(ws, msg);
      return;
    }

    if (msg.type === "br_crate_take") {
      brTakeCrateItem(ws, msg);
      return;
    }

    if (msg.type === "br_eliminate") {
      return;
    }

    if (
      msg.type === "br_inventory" &&
      ws.brMatch &&
      ws.brAlive
    ) {
      ws.brClientInventory =
        Array.isArray(msg.items)
          ? msg.items
              .slice(0, 12)
              .map(v => String(v).slice(0, 40))
          : [];

      return;
    }

    if (msg.type === "br_visibility") {
      const match = ws.brMatch;

      if (
        !match ||
        !ws.brAlive ||
        !ws.brLanded
      ) {
        return;
      }

      const ids = Array.isArray(msg.bots)
        ? new Set(
            msg.bots
              .slice(0, MAX_PLAYERS)
              .map(v => String(v).slice(0, 100))
          )
        : new Set();

      ws.brClientVisibleBots = ids;
      ws.brVisibilityAt = Date.now();

      for (const player of match.players.values()) {
        if (!player.isBot) continue;

        if (!player.brVisibleBy) {
          player.brVisibleBy = new Map();
        }

        if (ids.has(player.id)) {
          player.brVisibleBy.set(
            ws.id,
            ws.brVisibilityAt
          );
        } else {
          player.brVisibleBy.delete(ws.id);
        }
      }

      return;
    }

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
          x: Math.max(-2000, Math.min(2000, Number(pos.x))),
          y: Number.isFinite(Number(pos.y))
            ? Number(pos.y)
            : 0,
          z: Math.max(-2000, Math.min(2000, Number(pos.z)))
        };
      }

      if (Number.isFinite(Number(msg.rotation))) {
        ws.brRotation = Number(msg.rotation);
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
  }

  ws.on("close", () => {
    socialClose(ws);
    if (ws.brGroup) cancelGroupOf(ws);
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
