import { describe, expect, it } from 'vitest';
import {
  BINARY_HEADER_BYTES,
  CHUNK_SIZE_BYTES,
  DLP_MESSAGE_TYPES,
  createDlpMessage,
  decodeChunkFrame,
  encodeChunkFrame,
  formatBytes,
  formatEta,
  formatSpeed,
  isCompatibleProtocolVersion,
  parseDlpMessage,
  resolveDuplicateFileName,
  sanitizeFileName,
  sanitizeRelativePath,
} from '../protocol/dlp';
import { StreamingSha256 } from '../crypto/sha256';
import { decodeOfflinePacket, encodeOfflinePacket } from '../networking/signaling';

describe('DropLink Protocol (DLP v1.0)', () => {
  it('serializes and validates envelopes for all 19 message types', () => {
    expect(DLP_MESSAGE_TYPES).toHaveLength(19);
    for (const type of DLP_MESSAGE_TYPES) {
      const msg = createDlpMessage(type, 'sess-1', 'dev-a', { ok: true }, 'dev-b');
      const parsed = parseDlpMessage(JSON.stringify(msg));
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.message.type).toBe(type);
        expect(parsed.message.sessionId).toBe('sess-1');
        expect(parsed.message.senderId).toBe('dev-a');
        expect(parsed.message.receiverId).toBe('dev-b');
      }
    }
  });

  it('rejects incompatible versions, malformed JSON, array envelopes, and array payloads', () => {
    expect(isCompatibleProtocolVersion('1.0')).toBe(true);
    expect(isCompatibleProtocolVersion('1.4')).toBe(true);
    expect(isCompatibleProtocolVersion('1.0.2')).toBe(true);
    expect(isCompatibleProtocolVersion('2.0')).toBe(false);
    expect(isCompatibleProtocolVersion('0.9')).toBe(false);
    expect(isCompatibleProtocolVersion('1')).toBe(false);
    expect(isCompatibleProtocolVersion('')).toBe(false);
    expect(isCompatibleProtocolVersion('abc')).toBe(false);
    expect(parseDlpMessage('{broken').ok).toBe(false);
    expect(parseDlpMessage('[]').ok).toBe(false);
    expect(parseDlpMessage('null').ok).toBe(false);
    expect(
      parseDlpMessage(
        JSON.stringify({
          version: '2.0',
          type: 'DEVICE_INFO',
          sessionId: 's',
          senderId: 'd',
          payload: {},
        })
      ).ok
    ).toBe(false);
    expect(
      parseDlpMessage(
        JSON.stringify({
          version: '1.0',
          type: 'UNKNOWN_TYPE',
          sessionId: 's',
          senderId: 'd',
          payload: {},
        })
      ).ok
    ).toBe(false);
    expect(
      parseDlpMessage(
        JSON.stringify({
          version: '1.0',
          type: 'DEVICE_INFO',
          sessionId: 's',
          senderId: 'd',
          payload: [],
        })
      ).ok
    ).toBe(false);
    expect(
      parseDlpMessage(
        JSON.stringify({
          version: '1.0',
          type: 'DEVICE_INFO',
          sessionId: '',
          senderId: 'd',
          payload: {},
        })
      ).ok
    ).toBe(false);
  });

  it('round-trips binary DLP1 chunk frames including 0-byte, 64 KiB, and >4 GiB offsets', () => {
    // Normal frame
    const payload = new Uint8Array([1, 2, 3, 4, 250, 251, 255]);
    const buf = encodeChunkFrame(3, 131072, payload, true);
    const decoded = decodeChunkFrame(buf);
    expect(decoded).not.toBeNull();
    expect(decoded!.fileIndex).toBe(3);
    expect(decoded!.byteOffset).toBe(131072);
    expect(decoded!.payloadLength).toBe(payload.byteLength);
    expect(decoded!.isLastChunk).toBe(true);
    expect(Array.from(decoded!.payload)).toEqual(Array.from(payload));

    // 0-byte payload
    const emptyBuf = encodeChunkFrame(0, 0, new Uint8Array(0), true);
    expect(emptyBuf.byteLength).toBe(BINARY_HEADER_BYTES);
    const emptyDecoded = decodeChunkFrame(emptyBuf);
    expect(emptyDecoded).not.toBeNull();
    expect(emptyDecoded!.payloadLength).toBe(0);
    expect(emptyDecoded!.isLastChunk).toBe(true);

    // 64 KiB payload
    const bigPayload = new Uint8Array(CHUNK_SIZE_BYTES);
    bigPayload[0] = 42;
    bigPayload[CHUNK_SIZE_BYTES - 1] = 99;
    const bigBuf = encodeChunkFrame(1, 5 * 1024 * 1024 * 1024, bigPayload, false);
    expect(bigBuf.byteLength).toBe(BINARY_HEADER_BYTES + CHUNK_SIZE_BYTES);
    const bigDecoded = decodeChunkFrame(bigBuf);
    expect(bigDecoded).not.toBeNull();
    expect(bigDecoded!.byteOffset).toBe(5 * 1024 * 1024 * 1024);
    expect(bigDecoded!.isLastChunk).toBe(false);
    expect(bigDecoded!.payload[0]).toBe(42);
    expect(bigDecoded!.payload[CHUNK_SIZE_BYTES - 1]).toBe(99);
  });

  it('handles reuseBuffer and rejects truncated or invalid-magic frames', () => {
    const payload = new Uint8Array([10, 20, 30]);
    const exactReuse = new ArrayBuffer(BINARY_HEADER_BYTES + payload.byteLength);
    const outExact = encodeChunkFrame(2, 100, payload, false, exactReuse);
    expect(outExact).toBe(exactReuse);

    const largerReuse = new ArrayBuffer(128);
    const outLarger = encodeChunkFrame(2, 100, payload, false, largerReuse);
    expect(outLarger.byteLength).toBe(BINARY_HEADER_BYTES + payload.byteLength);
    expect(decodeChunkFrame(outLarger)!.payload[1]).toBe(20);

    const tinyReuse = new ArrayBuffer(4);
    const outTiny = encodeChunkFrame(2, 100, payload, false, tinyReuse);
    expect(outTiny).not.toBe(tinyReuse);
    expect(outTiny.byteLength).toBe(BINARY_HEADER_BYTES + payload.byteLength);

    // Truncated header
    expect(decodeChunkFrame(new ArrayBuffer(BINARY_HEADER_BYTES - 1))).toBeNull();
    // Truncated payload
    const valid = encodeChunkFrame(0, 0, new Uint8Array([1, 2, 3, 4]), false);
    expect(decodeChunkFrame(valid.slice(0, valid.byteLength - 1))).toBeNull();
    // Invalid magic
    const badMagic = valid.slice(0);
    new Uint8Array(badMagic)[0] = 0x00;
    expect(decodeChunkFrame(badMagic)).toBeNull();
  });

  it('sanitizes traversal attempts, control chars, and Windows reserved filenames', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFileName('CON.txt')).toBe('_CON.txt');
    expect(sanitizeFileName('NUL')).toBe('_NUL');
    expect(sanitizeFileName('com1.log')).toBe('_com1.log');
    expect(sanitizeFileName('LPT9')).toBe('_LPT9');
    expect(sanitizeFileName('bad\0name\n.txt')).toBe('badname.txt');
    expect(sanitizeFileName('a<b>c:d|e?f*g')).toBe('a_b_c_d_e_f_g');
    expect(sanitizeFileName('')).toBe('file');
    expect(sanitizeFileName('/')).toBe('file');
    expect(sanitizeRelativePath('../folder\\sub/../photo.jpg')).toBe('folder/sub/photo.jpg');
    expect(sanitizeRelativePath('')).toBe('file');
  });

  it('resolves duplicate filenames case-insensitively without overwriting', () => {
    const existing = new Set<string>();
    expect(resolveDuplicateFileName('report.pdf', existing)).toBe('report.pdf');
    expect(resolveDuplicateFileName('REPORT.pdf', existing)).toBe('REPORT (1).pdf');
    expect(resolveDuplicateFileName('report.pdf', existing)).toBe('report (2).pdf');
    expect(resolveDuplicateFileName('README', existing)).toBe('README');
    expect(resolveDuplicateFileName('README', existing)).toBe('README (1)');
    expect(resolveDuplicateFileName('.env', existing)).toBe('.env');
    expect(resolveDuplicateFileName('.env', existing)).toBe('.env (1)');
  });

  it('formats sizes, speeds, and ETAs cleanly', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(-5)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(2 * 1024 * 1024)).toBe('2.0 MB');
    expect(formatSpeed(0)).toBe('0 B/s');
    expect(formatSpeed(1024)).toBe('1.0 KB/s');
    expect(formatEta(10 * 1024 * 1024, 2 * 1024 * 1024)).toBe('5s');
    expect(formatEta(0, 1024)).toBe('—');
    expect(formatEta(1024, 0)).toBe('—');
    expect(formatEta(90, 1)).toBe('1m 30s');
    expect(formatEta(3660, 1)).toBe('1h 1m');
  });
});

describe('StreamingSha256', () => {
  it('matches NIST vectors for empty string and "abc"', () => {
    const empty = new StreamingSha256();
    expect(empty.digestHex()).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');

    const abc = new StreamingSha256();
    abc.update(new TextEncoder().encode('ab'));
    abc.update(new TextEncoder().encode('c'));
    expect(abc.digestHex()).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('Offline signaling packet codec', () => {
  it('round-trips DLP1 base64 SDP packets', () => {
    const packet = encodeOfflinePacket({
      role: 'offer',
      sdp: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' },
      device: { deviceId: 'dev-1', deviceName: 'Windows Edge', platform: 'web', protocolVersion: '1.0' },
    });
    expect(packet.startsWith('DLP1:')).toBe(true);
    const decoded = decodeOfflinePacket(packet);
    expect(decoded).not.toBeNull();
    expect(decoded!.device.deviceName).toBe('Windows Edge');
    expect(decoded!.role).toBe('offer');
  });
});
