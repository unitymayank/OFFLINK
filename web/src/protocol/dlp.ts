export const DLP_VERSION = '1.0';
export const DLP_MAJOR = 1;
export const CHUNK_SIZE_BYTES = 64 * 1024; // 64 KiB optimal SCTP frame
export const BUFFERED_HIGH_WATER_BYTES = 2 * 1024 * 1024; // 2 MiB
export const BUFFERED_LOW_WATER_BYTES = 512 * 1024; // 512 KiB
export const SESSION_TTL_MS = 5 * 60 * 1000;
export const BINARY_HEADER_BYTES = 24;
export const BINARY_MAGIC = 0x444c5031; // "DLP1"
export const FLAG_LAST_CHUNK = 0x01;

export const DLP_MESSAGE_TYPES = [
  'DISCOVER',
  'DEVICE_INFO',
  'PAIR_REQUEST',
  'PAIR_APPROVED',
  'PAIR_REJECTED',
  'TRANSFER_OFFER',
  'TRANSFER_ACCEPT',
  'TRANSFER_REJECT',
  'TRANSFER_START',
  'FILE_METADATA',
  'FILE_CHUNK',
  'TRANSFER_PROGRESS',
  'TRANSFER_PAUSE',
  'TRANSFER_RESUME',
  'TRANSFER_CANCEL',
  'TRANSFER_VERIFY',
  'TRANSFER_COMPLETE',
  'TRANSFER_ERROR',
  'SESSION_CLOSE',
] as const;

export type DlpMessageType = (typeof DLP_MESSAGE_TYPES)[number];

const MESSAGE_TYPE_SET = new Set<string>(DLP_MESSAGE_TYPES);

export type PlatformKind = 'android' | 'web';

export interface DeviceInfo {
  deviceId: string;
  deviceName: string;
  platform: PlatformKind;
  protocolVersion: string;
}

export interface FileManifestEntry {
  fileId: string;
  fileIndex: number;
  fileName: string;
  relativePath: string;
  mimeType: string;
  fileSize: number;
  chunkSize: number;
  totalChunks: number;
}

export interface DlpEnvelope<T = Record<string, unknown>> {
  version: string;
  type: DlpMessageType;
  sessionId: string;
  senderId: string;
  receiverId?: string;
  timestamp: number;
  payload: T;
}

export function createDlpMessage<T extends Record<string, unknown>>(
  type: DlpMessageType,
  sessionId: string,
  senderId: string,
  payload: T,
  receiverId?: string
): DlpEnvelope<T> {
  return {
    version: DLP_VERSION,
    type,
    sessionId,
    senderId,
    receiverId,
    timestamp: Date.now(),
    payload,
  };
}

export function isCompatibleProtocolVersion(remoteVersion: string): boolean {
  if (typeof remoteVersion !== 'string') return false;
  const trimmed = remoteVersion.trim();
  if (!/^\d+\.\d+/.test(trimmed)) return false;
  const parts = trimmed.split('.');
  const major = Number(parts[0]);
  return Number.isInteger(major) && major === DLP_MAJOR;
}

export function parseDlpMessage(raw: string): { ok: true; message: DlpEnvelope } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'Malformed JSON envelope' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Envelope must be a JSON object' };
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.version !== 'string' || !isCompatibleProtocolVersion(obj.version)) {
    return { ok: false, error: `Incompatible protocol version: ${String(obj.version)}` };
  }
  if (typeof obj.type !== 'string' || !MESSAGE_TYPE_SET.has(obj.type)) {
    return { ok: false, error: `Unsupported message type: ${String(obj.type)}` };
  }
  if (typeof obj.sessionId !== 'string' || !obj.sessionId) {
    return { ok: false, error: 'Missing sessionId' };
  }
  if (typeof obj.senderId !== 'string' || !obj.senderId) {
    return { ok: false, error: 'Missing senderId' };
  }
  if (!obj.payload || typeof obj.payload !== 'object' || Array.isArray(obj.payload)) {
    return { ok: false, error: 'Missing payload object' };
  }
  return {
    ok: true,
    message: {
      version: obj.version,
      type: obj.type as DlpMessageType,
      sessionId: obj.sessionId,
      senderId: obj.senderId,
      receiverId: typeof obj.receiverId === 'string' ? obj.receiverId : undefined,
      timestamp: typeof obj.timestamp === 'number' ? obj.timestamp : Date.now(),
      payload: obj.payload as Record<string, unknown>,
    },
  };
}

/**
 * Encodes a binary chunk frame into a reusable or freshly allocated ArrayBuffer.
 * Header: 24 bytes ("DLP1", fileIndex u32, byteOffset u64, payloadLen u32, flags u32).
 */
export function encodeChunkFrame(
  fileIndex: number,
  byteOffset: number,
  payload: Uint8Array,
  isLastChunk: boolean,
  reuseBuffer?: ArrayBuffer
): ArrayBuffer {
  const totalLen = BINARY_HEADER_BYTES + payload.byteLength;
  const buf =
    reuseBuffer && reuseBuffer.byteLength >= totalLen ? reuseBuffer : new ArrayBuffer(totalLen);
  const view = new DataView(buf, 0, totalLen);
  view.setUint32(0, BINARY_MAGIC, false);
  view.setUint32(4, fileIndex, false);
  view.setBigUint64(8, BigInt(byteOffset), false);
  view.setUint32(16, payload.byteLength, false);
  view.setUint32(20, isLastChunk ? FLAG_LAST_CHUNK : 0, false);
  new Uint8Array(buf, BINARY_HEADER_BYTES, payload.byteLength).set(payload);
  return totalLen === buf.byteLength ? buf : buf.slice(0, totalLen);
}

export interface DecodedChunkFrame {
  fileIndex: number;
  byteOffset: number;
  payloadLength: number;
  isLastChunk: boolean;
  payload: Uint8Array;
}

export function decodeChunkFrame(buffer: ArrayBuffer): DecodedChunkFrame | null {
  if (buffer.byteLength < BINARY_HEADER_BYTES) return null;
  const view = new DataView(buffer);
  if (view.getUint32(0, false) !== BINARY_MAGIC) return null;
  const fileIndex = view.getUint32(4, false);
  const byteOffset = Number(view.getBigUint64(8, false));
  const payloadLength = view.getUint32(16, false);
  const flags = view.getUint32(20, false);
  if (BINARY_HEADER_BYTES + payloadLength > buffer.byteLength) return null;
  return {
    fileIndex,
    byteOffset,
    payloadLength,
    isLastChunk: (flags & FLAG_LAST_CHUNK) !== 0,
    payload: new Uint8Array(buffer, BINARY_HEADER_BYTES, payloadLength),
  };
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function sanitizeFileName(raw: string): string {
  // Strip path separators, null bytes, and control chars
  const base = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .split(/[\\/]/)
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .pop() ?? 'file';
  const cleaned = base.replace(/[<>:"|?*]/g, '_').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'file';
  return WINDOWS_RESERVED.test(cleaned) ? `_${cleaned}` : cleaned;
}

export function sanitizeRelativePath(raw: string): string {
  const parts = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => sanitizeFileName(seg));
  return parts.join('/') || 'file';
}

export function resolveDuplicateFileName(name: string, existing: Set<string>): string {
  const safe = sanitizeFileName(name);
  if (!existing.has(safe.toLowerCase())) {
    existing.add(safe.toLowerCase());
    return safe;
  }
  const dot = safe.lastIndexOf('.');
  const stem = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : '';
  let n = 1;
  while (existing.has(`${stem} (${n})${ext}`.toLowerCase())) {
    n++;
  }
  const finalName = `${stem} (${n})${ext}`;
  existing.add(finalName.toLowerCase());
  return finalName;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, i);
  return `${val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 B/s';
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatEta(remainingBytes: number, bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0 || remainingBytes <= 0) return '—';
  const sec = Math.ceil(remainingBytes / bytesPerSec);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return `${min}m ${rem}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}
