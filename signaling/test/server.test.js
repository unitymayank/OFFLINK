import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createSignalingServer, generateSessionCode } from '../src/server.js';

function nextMessage(ws) {
  return new Promise((resolve, reject) => {
    const onMsg = (data) => {
      cleanup();
      resolve(JSON.parse(data.toString('utf8')));
    };
    const onErr = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      ws.off('message', onMsg);
      ws.off('error', onErr);
    };
    ws.on('message', onMsg);
    ws.on('error', onErr);
  });
}

function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

test('generateSessionCode returns 6-char uppercase alphanumeric code', () => {
  const code = generateSessionCode();
  assert.match(code, /^[A-Z2-9]{6}$/);
});

test('signaling server pairs host and guest and relays SDP/ICE signal', async () => {
  const srv = createSignalingServer({ port: 0, sessionTtlMs: 30_000 });
  const addr = await srv.listen(0);
  const url = `ws://127.0.0.1:${addr.port}`;

  const host = await openWs(url);
  const guest = await openWs(url);

  try {
    host.send(
      JSON.stringify({
        type: 'CREATE_SESSION',
        deviceInfo: { deviceId: 'dev-host', deviceName: 'Pixel 9', platform: 'android' },
      })
    );
    const created = await nextMessage(host);
    assert.equal(created.type, 'SESSION_CREATED');
    assert.match(created.code, /^[A-Z2-9]{6}$/);
    assert.ok(created.token);

    const peerJoinedPromise = nextMessage(host);
    guest.send(
      JSON.stringify({
        type: 'JOIN_SESSION',
        code: created.code,
        token: created.token,
        deviceInfo: { deviceId: 'dev-guest', deviceName: 'Windows Edge', platform: 'web' },
      })
    );
    const joined = await nextMessage(guest);
    const peerJoined = await peerJoinedPromise;
    assert.equal(joined.type, 'SESSION_JOINED');
    assert.equal(joined.peerInfo.deviceName, 'Pixel 9');
    assert.equal(peerJoined.type, 'PEER_JOINED');
    assert.equal(peerJoined.peerInfo.deviceName, 'Windows Edge');

    const signalPromise = nextMessage(guest);
    host.send(JSON.stringify({ type: 'SIGNAL', payload: { kind: 'offer', sdp: 'v=0...' } }));
    const relayed = await signalPromise;
    assert.equal(relayed.type, 'SIGNAL');
    assert.equal(relayed.from, 'host');
    assert.equal(relayed.payload.kind, 'offer');

    // Invalid token rejection
    const badGuest = await openWs(url);
    badGuest.send(JSON.stringify({ type: 'JOIN_SESSION', code: created.code, token: 'wrong' }));
    const err = await nextMessage(badGuest);
    assert.equal(err.type, 'ERROR');
    assert.equal(err.code, 'PAIRING_REJECTED');
    badGuest.close();

    // Health endpoint
    const healthRes = await fetch(`http://127.0.0.1:${addr.port}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.activeSessions, 1);
  } finally {
    host.close();
    guest.close();
    await srv.close();
  }
});

test('signaling server rejects malformed JSON safely', async () => {
  const srv = createSignalingServer({ port: 0 });
  const addr = await srv.listen(0);
  const ws = await openWs(`ws://127.0.0.1:${addr.port}`);
  try {
    ws.send('{not-json');
    const res = await nextMessage(ws);
    assert.equal(res.type, 'ERROR');
    assert.equal(res.code, 'MALFORMED_MESSAGE');

    ws.send(JSON.stringify({ payload: 'no-type' }));
    const res2 = await nextMessage(ws);
    assert.equal(res2.type, 'ERROR');
    assert.equal(res2.code, 'MALFORMED_MESSAGE');
  } finally {
    ws.close();
    await srv.close();
  }
});

test('health returns 200 and unknown HTTP route returns 404', async () => {
  const srv = createSignalingServer({ port: 0 });
  const addr = await srv.listen(0);
  try {
    const okRes = await fetch(`http://127.0.0.1:${addr.port}/health`);
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.activeSessions, 0);

    const notFound = await fetch(`http://127.0.0.1:${addr.port}/unknown`);
    assert.equal(notFound.status, 404);
  } finally {
    await srv.close();
  }
});

test('JOIN_SESSION handles wrong code and full session', async () => {
  const srv = createSignalingServer({ port: 0, sessionTtlMs: 30_000 });
  const addr = await srv.listen(0);
  const url = `ws://127.0.0.1:${addr.port}`;

  const host = await openWs(url);
  const guest1 = await openWs(url);
  const guest2 = await openWs(url);

  try {
    // Wrong code
    guest1.send(JSON.stringify({ type: 'JOIN_SESSION', code: 'ZZZZZZ' }));
    const notFound = await nextMessage(guest1);
    assert.equal(notFound.type, 'ERROR');
    assert.equal(notFound.code, 'SESSION_NOT_FOUND');

    // Create session & join with guest1
    host.send(JSON.stringify({ type: 'CREATE_SESSION', deviceInfo: { deviceName: 'Host' } }));
    const created = await nextMessage(host);

    const peerJoined = nextMessage(host);
    guest1.send(JSON.stringify({ type: 'JOIN_SESSION', code: created.code, token: created.token }));
    await nextMessage(guest1);
    await peerJoined;

    // Full session
    guest2.send(JSON.stringify({ type: 'JOIN_SESSION', code: created.code, token: created.token }));
    const full = await nextMessage(guest2);
    assert.equal(full.type, 'ERROR');
    assert.equal(full.code, 'SESSION_FULL');
  } finally {
    host.close();
    guest1.close();
    guest2.close();
    await srv.close();
  }
});

test('SIGNAL handles before peer joins, guest->host, and CLOSE_SESSION', async () => {
  const srv = createSignalingServer({ port: 0, sessionTtlMs: 30_000 });
  const addr = await srv.listen(0);
  const url = `ws://127.0.0.1:${addr.port}`;

  const host = await openWs(url);
  const guest = await openWs(url);

  try {
    // SIGNAL before creating a session
    host.send(JSON.stringify({ type: 'SIGNAL', payload: { kind: 'offer' } }));
    const noSession = await nextMessage(host);
    assert.equal(noSession.type, 'ERROR');
    assert.equal(noSession.code, 'SESSION_NOT_FOUND');

    host.send(JSON.stringify({ type: 'CREATE_SESSION' }));
    const created = await nextMessage(host);

    // SIGNAL before peer joins
    host.send(JSON.stringify({ type: 'SIGNAL', payload: { kind: 'offer' } }));
    const noPeer = await nextMessage(host);
    assert.equal(noPeer.type, 'ERROR');
    assert.equal(noPeer.code, 'PEER_NOT_CONNECTED');

    // Guest joins and sends SIGNAL -> host
    const peerJoined = nextMessage(host);
    guest.send(JSON.stringify({ type: 'JOIN_SESSION', code: created.code }));
    await nextMessage(guest);
    await peerJoined;

    const hostSignalPromise = nextMessage(host);
    guest.send(JSON.stringify({ type: 'SIGNAL', payload: { kind: 'answer', sdp: 'v=0...' } }));
    const fromGuest = await hostSignalPromise;
    assert.equal(fromGuest.type, 'SIGNAL');
    assert.equal(fromGuest.from, 'guest');
    assert.equal(fromGuest.payload.kind, 'answer');

    // CLOSE_SESSION notifies other peer and deletes session
    const closedPromise = nextMessage(guest);
    host.send(JSON.stringify({ type: 'CLOSE_SESSION' }));
    const closed = await closedPromise;
    assert.equal(closed.type, 'SESSION_CLOSED');
    assert.equal(closed.code, created.code);
    assert.equal(srv.sessions.size, 0);
  } finally {
    host.close();
    guest.close();
    await srv.close();
  }
});

test('PING/PONG and unknown message type', async () => {
  const srv = createSignalingServer({ port: 0 });
  const addr = await srv.listen(0);
  const ws = await openWs(`ws://127.0.0.1:${addr.port}`);
  try {
    ws.send(JSON.stringify({ type: 'PING' }));
    const pong = await nextMessage(ws);
    assert.equal(pong.type, 'PONG');
    assert.equal(typeof pong.timestamp, 'number');

    ws.send(JSON.stringify({ type: 'NOT_A_REAL_TYPE' }));
    const err = await nextMessage(ws);
    assert.equal(err.type, 'ERROR');
    assert.equal(err.code, 'UNKNOWN_MESSAGE');
  } finally {
    ws.close();
    await srv.close();
  }
});

test('TTL expiry removes session and rejects join', async () => {
  const srv = createSignalingServer({ port: 0, sessionTtlMs: 50 });
  const addr = await srv.listen(0);
  const url = `ws://127.0.0.1:${addr.port}`;

  const host = await openWs(url);
  const guest = await openWs(url);
  try {
    host.send(JSON.stringify({ type: 'CREATE_SESSION' }));
    const created = await nextMessage(host);
    const expiredPromise = nextMessage(host);

    await new Promise((r) => setTimeout(r, 100));

    // Trigger cleanup via guest JOIN_SESSION
    guest.send(JSON.stringify({ type: 'JOIN_SESSION', code: created.code }));
    const [expiredMsg, joinErr] = await Promise.all([expiredPromise, nextMessage(guest)]);
    assert.equal(expiredMsg.type, 'SESSION_EXPIRED');
    assert.equal(expiredMsg.code, created.code);
    assert.equal(joinErr.type, 'ERROR');
    assert.equal(joinErr.code, 'SESSION_NOT_FOUND');
    assert.equal(srv.sessions.size, 0);
  } finally {
    host.close();
    guest.close();
    await srv.close();
  }
});

test('disconnect cleanup notifies peer and frees guest slot or removes host session', async () => {
  const srv = createSignalingServer({ port: 0, sessionTtlMs: 30_000 });
  const addr = await srv.listen(0);
  const url = `ws://127.0.0.1:${addr.port}`;

  const host = await openWs(url);
  const guest1 = await openWs(url);
  const guest2 = await openWs(url);
  try {
    host.send(JSON.stringify({ type: 'CREATE_SESSION' }));
    const created = await nextMessage(host);

    const p1 = nextMessage(host);
    guest1.send(JSON.stringify({ type: 'JOIN_SESSION', code: created.code }));
    await nextMessage(guest1);
    await p1;

    // Guest disconnects -> host gets PEER_DISCONNECTED, session stays open
    const guestDisc = nextMessage(host);
    guest1.close();
    assert.equal((await guestDisc).type, 'PEER_DISCONNECTED');
    assert.equal(srv.sessions.size, 1);

    // Another guest can join now
    const p2 = nextMessage(host);
    guest2.send(JSON.stringify({ type: 'JOIN_SESSION', code: created.code }));
    await nextMessage(guest2);
    await p2;

    // Host disconnects -> guest gets PEER_DISCONNECTED, session deleted
    const hostDisc = nextMessage(guest2);
    host.close();
    assert.equal((await hostDisc).type, 'PEER_DISCONNECTED');
    assert.equal(srv.sessions.size, 0);
  } finally {
    guest2.close();
    await srv.close();
  }
});

