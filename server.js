const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

const PORT = process.env.PORT || 3001;
const HOST = '0.0.0.0';
const MAX_PLAYERS = 6;
const TRANSITION_SEC = 7;

const rooms = new Map(); // code -> { code, hostId, friendlyFire, started, players: Map, transTimer: null, transTarget: null }

function makeCode() {
  const n = Math.floor(1000 + Math.random() * 9000);
  return 'ZONA-' + n;
}

function makeId() {
  return crypto.randomBytes(6).toString('hex');
}

function broadcast(room, obj, exceptId = null) {
  const raw = JSON.stringify(obj);
  for (const [id, p] of room.players.entries()) {
    if (id === exceptId) continue;
    if (p.ws.readyState === WebSocket.OPEN) p.ws.send(raw);
  }
}

function lobbyPayload(room) {
  return {
    type: 'lobby',
    code: room.code,
    hostId: room.hostId,
    friendlyFire: room.friendlyFire,
    maxPlayers: room.maxPlayers || MAX_PLAYERS,
    started: room.started,
    players: Array.from(room.players.values()).map(p => ({
      id: p.id, nick: p.nick, ready: !!p.ready, downed: p.downed, dead: p.dead, hp: p.hp
    }))
  };
}

function checkTeamWipe(room) {
  if (!room.started || room.players.size === 0) return;
  const allOut = Array.from(room.players.values()).every(p => p.downed || p.dead);
  if (allOut) {
    for (const p of room.players.values()) {
      p.downed = false; p.dead = false; p.hp = 100;
    }
    broadcast(room, { type: 'team_wipe' });
  }
}

const server = http.createServer((req, res) => {
  const reqPath = (req.url || '/').split('?')[0];
  if (reqPath === '/' || reqPath === '/index.html' || reqPath === '/stalker_zone.html') {
    const htmlPath = path.join(__dirname, 'stalker_zone.html');
    fs.readFile(htmlPath, (err, data) => {
      if (err) { res.writeHead(404); res.end('stalker_zone.html not found'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('S.T.A.L.K.E.R. Zone MP server is running.');
});

const wss = new WebSocket.Server({ server });

wss.on('connection', (ws) => {
  let myRoom = null;
  let myId = makeId();

  function leaveRoom() {
    if (!myRoom) return;
    myRoom.players.delete(myId);
    if (myRoom.players.size === 0) {
      if (myRoom.transTimer) clearTimeout(myRoom.transTimer);
      rooms.delete(myRoom.code);
    } else {
      if (myRoom.hostId === myId) {
        myRoom.hostId = myRoom.players.keys().next().value;
      }
      broadcast(myRoom, lobbyPayload(myRoom));
      checkTeamWipe(myRoom);
    }
    myRoom = null;
  }

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }

    if (msg.type === 'create') {
      leaveRoom();
      let code = makeCode();
      while (rooms.has(code)) code = makeCode();
      const reqMax = Math.max(2, Math.min(MAX_PLAYERS, parseInt(msg.maxPlayers, 10) || MAX_PLAYERS));
      const room = {
        code, hostId: myId, friendlyFire: false, maxPlayers: reqMax, started: false,
        players: new Map(), transTimer: null, transTarget: null
      };
      room.players.set(myId, {
        id: myId, nick: String(msg.nick || 'Сталкер').slice(0, 16),
        ws, x: 0, y: 0, z: 0, yaw: 0, hp: 100, ready: false, downed: false, dead: false
      });
      rooms.set(code, room);
      myRoom = room;
      ws.send(JSON.stringify({ ...lobbyPayload(room), type: 'joined', id: myId }));
      return;
    }

    if (msg.type === 'join') {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) { ws.send(JSON.stringify({ type: 'error', message: 'Комната не найдена: ' + code })); return; }
      const cap = room.maxPlayers || MAX_PLAYERS;
      if (room.players.size >= cap) { ws.send(JSON.stringify({ type: 'error', message: `Комната заполнена (макс. ${cap})` })); return; }
      leaveRoom();
      room.players.set(myId, {
        id: myId, nick: String(msg.nick || 'Сталкер').slice(0, 16),
        ws, x: 0, y: 0, z: 0, yaw: 0, hp: 100, ready: false, downed: false, dead: false
      });
      myRoom = room;
      ws.send(JSON.stringify({ ...lobbyPayload(room), type: 'joined', id: myId }));
      broadcast(room, lobbyPayload(room), myId);
      return;
    }

    if (!myRoom) return;
    const me = myRoom.players.get(myId);
    if (!me) return;

    if (msg.type === 'leave') { leaveRoom(); return; }

    if (msg.type === 'ff' && myRoom.hostId === myId && !myRoom.started) {
      myRoom.friendlyFire = !!msg.enabled;
      broadcast(myRoom, lobbyPayload(myRoom));
      return;
    }

    if (msg.type === 'start' && myRoom.hostId === myId) {
      myRoom.started = true;
      broadcast(myRoom, { type: 'start', friendlyFire: myRoom.friendlyFire });
      return;
    }

    if (msg.type === 'state') {
      me.x = msg.x; me.y = msg.y; me.z = msg.z;
      me.yaw = msg.yaw; me.hp = msg.hp;
      me.downed = !!msg.downed; me.dead = !!msg.dead;
      broadcast(myRoom, {
        type: 'state', id: myId, nick: me.nick,
        x: msg.x, y: msg.y, z: msg.z, yaw: msg.yaw, pitch: msg.pitch,
        hp: msg.hp, weapon: msg.weapon, downed: me.downed, dead: me.dead
      }, myId);
      return;
    }

    if (msg.type === 'downed') {
      me.downed = true;
      checkTeamWipe(myRoom);
      return;
    }

    if (msg.type === 'dead') {
      me.downed = false; me.dead = true;
      checkTeamWipe(myRoom);
      return;
    }

    if (msg.type === 'revive') {
      const target = myRoom.players.get(msg.targetId);
      if (target) {
        target.downed = false; target.dead = false; target.hp = 40;
        broadcast(myRoom, { type: 'revived', targetId: target.id, byNick: me.nick });
      }
      return;
    }

    if (msg.type === 'ready') {
      me.ready = !!msg.ready;
      broadcast(myRoom, lobbyPayload(myRoom));
      return;
    }

    if (msg.type === 'enemy_hit' || msg.type === 'enemy_kill' || msg.type === 'artifact_take') {
      broadcast(myRoom, msg, myId);
      return;
    }

    if (msg.type === 'enemy_sync') {
      broadcast(myRoom, msg, myId);
      return;
    }

    if (msg.type === 'drop_item') {
      broadcast(myRoom, msg, myId);
      return;
    }

    if (msg.type === 'pickup_item') {
      broadcast(myRoom, msg, myId);
      return;
    }

    if (msg.type === 'ff_hit' && myRoom.friendlyFire) {
      broadcast(myRoom, { type: 'ff_hit', targetId: msg.targetId, dmg: msg.dmg, byNick: me.nick });
      return;
    }

    if (msg.type === 'transition_start' && !myRoom.transTimer) {
      myRoom.transTarget = msg.to;
      broadcast(myRoom, { type: 'transition_start', to: msg.to, label: msg.label, seconds: TRANSITION_SEC });
      myRoom.transTimer = setTimeout(() => {
        const dest = myRoom.transTarget;
        myRoom.transTimer = null; myRoom.transTarget = null;
        for (const p of myRoom.players.values()) { p.downed = false; p.dead = false; if (p.hp < 50) p.hp = 50; }
        broadcast(myRoom, { type: 'transition_go', to: dest });
      }, TRANSITION_SEC * 1000);
      return;
    }
  });

  ws.on('close', leaveRoom);
});

server.listen(PORT, HOST, () => {
  console.log(`S.T.A.L.K.E.R. Zone MP server running on http://${HOST}:${PORT}`);
});
