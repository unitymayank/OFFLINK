import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';

const DEFAULT_PORT = Number(process.env.PORT || 8080);
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS || 5 * 60 * 1000);
const MAX_PAYLOAD_BYTES = 64 * 1024; // Strict cap: SDP/ICE metadata only, never file bytes
const MAX_SESSIONS = 10_000;

/**
 * Generates a short-lived CSPRNG session code (6 uppercase alphanumeric chars)
 * for human-friendly pairing fallback alongside QR codes.
 */
export function generateSessionCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += alphabet[bytes[i] % alphabet.length];
  }
  return code;
}

export function createSignalingServer({
  port = DEFAULT_PORT,
  sessionTtlMs = SESSION_TTL_MS,
  maxPayloadBytes = MAX_PAYLOAD_BYTES,
} = {}) {
  /** @type {Map<string, { code: string, token: string, host: any, guest: any, hostInfo: any, guestInfo: any, expiresAt: number }>} */
  const sessions = new Map();
  /** @type {Map<any, { sessionCode: string | null, role: 'host' | 'guest' | null, deviceId: string | null, room: string, deviceInfo: any }>} */
  const clientMeta = new Map();
  /** @type {Map<string, Set<any>>} */
  const rooms = new Map();

  function getRoomKey(req) {
    const fwd = req?.headers?.['x-forwarded-for'];
    const rawIp = Array.isArray(fwd) ? fwd[0] : (fwd || req?.socket?.remoteAddress || 'local');
    return String(rawIp).split(',')[0].trim();
  }

  function broadcastPeers(room) {
    const members = rooms.get(room);
    if (!members) return;
    const list = [];
    for (const ws of members) {
      const m = clientMeta.get(ws);
      if (ws.readyState === 1 && m?.deviceInfo?.deviceId) {
        list.push(m.deviceInfo);
      }
    }
    for (const ws of members) {
      const m = clientMeta.get(ws);
      const others = list.filter((p) => p.deviceId !== m?.deviceInfo?.deviceId);
      sendSafe(ws, { type: 'PEERS_UPDATED', peers: others });
    }
  }

  function findPeerSocket(room, targetDeviceId) {
    const members = rooms.get(room);
    if (!members) return null;
    for (const ws of members) {
      const m = clientMeta.get(ws);
      if (ws.readyState === 1 && m?.deviceInfo?.deviceId === targetDeviceId) {
        return ws;
      }
    }
    return null;
  }

  function generatePairingCode() {
    const num = crypto.randomInt(100000, 1000000);
    return String(num);
  }

  const cleanupExpired = () => {
    const now = Date.now();
    for (const [code, s] of sessions) {
      if (s.expiresAt <= now) {
        sendSafe(s.host, { type: 'SESSION_EXPIRED', code });
        sendSafe(s.guest, { type: 'SESSION_EXPIRED', code });
        sessions.delete(code);
      }
    }
  };

  const cleanupTimer = setInterval(cleanupExpired, 30_000);
  cleanupTimer.unref?.();

  const httpServer = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          protocolVersion: '1.0',
          activeSessions: sessions.size,
          uptimeSec: Math.round(process.uptime()),
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: maxPayloadBytes,
  });

  function sendSafe(ws, obj) {
    if (ws && ws.readyState === 1 /* OPEN */) {
      ws.send(JSON.stringify(obj));
    }
  }

  function handleMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      sendSafe(ws, { type: 'ERROR', code: 'MALFORMED_MESSAGE', message: 'Invalid JSON' });
      return;
    }

    if (!msg || typeof msg.type !== 'string') {
      sendSafe(ws, { type: 'ERROR', code: 'MALFORMED_MESSAGE', message: 'Missing message type' });
      return;
    }

    cleanupExpired();
    const meta = clientMeta.get(ws) ?? { sessionCode: null, role: null, deviceId: null };

    switch (msg.type) {
      case 'CREATE_SESSION': {
        if (sessions.size >= MAX_SESSIONS) {
          sendSafe(ws, { type: 'ERROR', code: 'SERVER_BUSY', message: 'Too many active sessions' });
          return;
        }
        let code = generateSessionCode();
        while (sessions.has(code)) code = generateSessionCode();
        const token = crypto.randomBytes(16).toString('hex');
        const expiresAt = Date.now() + sessionTtlMs;
        sessions.set(code, {
          code,
          token,
          host: ws,
          guest: null,
          hostInfo: msg.deviceInfo ?? null,
          guestInfo: null,
          expiresAt,
        });
        meta.sessionCode = code;
        meta.role = 'host';
        meta.deviceId = msg.deviceInfo?.deviceId ?? null;
        clientMeta.set(ws, meta);
        sendSafe(ws, { type: 'SESSION_CREATED', code, token, expiresAt });
        return;
      }

      case 'JOIN_SESSION': {
        const code = String(msg.code ?? '').trim().toUpperCase();
        const session = sessions.get(code);
        if (!session) {
          sendSafe(ws, { type: 'ERROR', code: 'SESSION_NOT_FOUND', message: 'Session not found or expired' });
          return;
        }
        if (session.expiresAt <= Date.now()) {
          sessions.delete(code);
          sendSafe(ws, { type: 'ERROR', code: 'PAIRING_EXPIRED', message: 'Session expired' });
          return;
        }
        if (msg.token && msg.token !== session.token) {
          sendSafe(ws, { type: 'ERROR', code: 'PAIRING_REJECTED', message: 'Invalid session token' });
          return;
        }
        if (session.guest && session.guest !== ws && session.guest.readyState === 1) {
          sendSafe(ws, { type: 'ERROR', code: 'SESSION_FULL', message: 'Session already has two peers' });
          return;
        }
        session.guest = ws;
        session.guestInfo = msg.deviceInfo ?? null;
        meta.sessionCode = code;
        meta.role = 'guest';
        meta.deviceId = msg.deviceInfo?.deviceId ?? null;
        clientMeta.set(ws, meta);
        sendSafe(ws, {
          type: 'SESSION_JOINED',
          code,
          peerInfo: session.hostInfo,
          expiresAt: session.expiresAt,
        });
        sendSafe(session.host, {
          type: 'PEER_JOINED',
          code,
          peerInfo: session.guestInfo,
        });
        return;
      }

      case 'SIGNAL': {
        const code = meta.sessionCode;
        if (!code || !sessions.has(code)) {
          sendSafe(ws, { type: 'ERROR', code: 'SESSION_NOT_FOUND', message: 'Not in an active session' });
          return;
        }
        const session = sessions.get(code);
        const target = meta.role === 'host' ? session.guest : session.host;
        if (!target) {
          sendSafe(ws, { type: 'ERROR', code: 'PEER_NOT_CONNECTED', message: 'Remote peer not yet joined' });
          return;
        }
        sendSafe(target, {
          type: 'SIGNAL',
          code,
          from: meta.role,
          payload: msg.payload,
        });
        return;
      }

      case 'CLOSE_SESSION': {
        const code = meta.sessionCode;
        if (code && sessions.has(code)) {
          const session = sessions.get(code);
          const other = meta.role === 'host' ? session.guest : session.host;
          sendSafe(other, { type: 'SESSION_CLOSED', code });
          sessions.delete(code);
        }
        meta.sessionCode = null;
        meta.role = null;
        return;
      }

      case 'REGISTER_PEER': {
        if (!msg.deviceInfo?.deviceId) {
          sendSafe(ws, { type: 'ERROR', code: 'MALFORMED_MESSAGE', message: 'Missing deviceInfo.deviceId' });
          return;
        }
        meta.deviceId = msg.deviceInfo.deviceId;
        meta.deviceInfo = msg.deviceInfo;
        clientMeta.set(ws, meta);
        let members = rooms.get(meta.room);
        if (!members) {
          members = new Set();
          rooms.set(meta.room, members);
        }
        members.add(ws);
        broadcastPeers(meta.room);
        return;
      }

      case 'PAIR_REQUEST': {
        const targetId = String(msg.targetDeviceId ?? '');
        const target = findPeerSocket(meta.room, targetId);
        if (!target) {
          sendSafe(ws, { type: 'ERROR', code: 'DEVICE_NOT_FOUND', message: 'That device is no longer online on your Wi-Fi.' });
          return;
        }
        const pairingCode = generatePairingCode();
        let sessionCode = generateSessionCode();
        while (sessions.has(sessionCode)) sessionCode = generateSessionCode();
        const token = crypto.randomBytes(16).toString('hex');
        const expiresAt = Date.now() + sessionTtlMs;
        sessions.set(sessionCode, {
          code: sessionCode,
          token,
          host: ws,
          guest: target,
          hostInfo: meta.deviceInfo ?? null,
          guestInfo: clientMeta.get(target)?.deviceInfo ?? null,
          expiresAt,
        });
        meta.sessionCode = sessionCode;
        meta.role = 'host';
        clientMeta.set(ws, meta);
        const targetMeta = clientMeta.get(target);
        if (targetMeta) {
          targetMeta.sessionCode = sessionCode;
          targetMeta.role = 'guest';
          clientMeta.set(target, targetMeta);
        }
        sendSafe(ws, {
          type: 'PAIR_CODE_ISSUED',
          sessionCode,
          pairingCode,
          peerInfo: clientMeta.get(target)?.deviceInfo ?? null,
          expiresAt,
        });
        sendSafe(target, {
          type: 'PAIR_REQUEST',
          sessionCode,
          pairingCode,
          peerInfo: meta.deviceInfo ?? null,
          expiresAt,
        });
        return;
      }

      case 'PAIR_RESPOND': {
        const sessionCode = String(msg.sessionCode ?? meta.sessionCode ?? '');
        const session = sessions.get(sessionCode);
        if (!session) {
          sendSafe(ws, { type: 'ERROR', code: 'PAIRING_EXPIRED', message: 'Pairing request expired.' });
          return;
        }
        const accepted = Boolean(msg.accepted);
        if (!accepted) {
          sendSafe(session.host, { type: 'PAIR_DECLINED', sessionCode, peerInfo: session.guestInfo });
          sessions.delete(sessionCode);
          return;
        }
        sendSafe(session.host, { type: 'PAIR_APPROVED', sessionCode, peerInfo: session.guestInfo });
        sendSafe(session.guest, { type: 'PAIR_APPROVED', sessionCode, peerInfo: session.hostInfo });
        return;
      }

      case 'PING': {
        sendSafe(ws, { type: 'PONG', timestamp: Date.now() });
        return;
      }

      default:
        sendSafe(ws, {
          type: 'ERROR',
          code: 'UNKNOWN_MESSAGE',
          message: `Unsupported signaling message type: ${msg.type}`,
        });
    }
  }

  wss.on('connection', (ws, req) => {
    const room = getRoomKey(req);
    clientMeta.set(ws, { sessionCode: null, role: null, deviceId: null, room, deviceInfo: null });
    ws.on('message', (data) => handleMessage(ws, data));
    ws.on('close', () => {
      const meta = clientMeta.get(ws);
      if (meta?.sessionCode && sessions.has(meta.sessionCode)) {
        const session = sessions.get(meta.sessionCode);
        const other = meta.role === 'host' ? session.guest : session.host;
        sendSafe(other, { type: 'PEER_DISCONNECTED', code: meta.sessionCode });
        if (meta.role === 'host') {
          sessions.delete(meta.sessionCode);
        } else {
          session.guest = null;
          session.guestInfo = null;
        }
      }
      if (meta?.room) {
        const members = rooms.get(meta.room);
        if (members) {
          members.delete(ws);
          if (members.size === 0) rooms.delete(meta.room);
          else broadcastPeers(meta.room);
        }
      }
      clientMeta.delete(ws);
    });
  });

  return {
    httpServer,
    wss,
    sessions,
    listen: (p = port) =>
      new Promise((resolve) => {
        httpServer.listen(p, () => resolve(httpServer.address()));
      }),
    close: () =>
      new Promise((resolve) => {
        clearInterval(cleanupTimer);
        for (const ws of wss.clients) ws.terminate();
        wss.close(() => httpServer.close(() => resolve()));
      }),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const srv = createSignalingServer();
  srv.listen().then((addr) => {
    const port = typeof addr === 'object' && addr ? addr.port : DEFAULT_PORT;
    console.log(`DropLink signaling server listening on :${port} (SDP/ICE metadata only)`);
  });
}
