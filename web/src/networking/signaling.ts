import type { DeviceInfo } from '../protocol/dlp';

export type SignalingEvent =
  | { type: 'SESSION_CREATED'; code: string; token: string; expiresAt: number }
  | { type: 'SESSION_JOINED'; code: string; peerInfo: DeviceInfo | null; expiresAt: number }
  | { type: 'PEER_JOINED'; code: string; peerInfo: DeviceInfo | null }
  | { type: 'PEERS_UPDATED'; peers: DeviceInfo[] }
  | { type: 'PAIR_CODE_ISSUED'; sessionCode: string; pairingCode: string; peerInfo: DeviceInfo | null; expiresAt: number }
  | { type: 'PAIR_REQUEST'; sessionCode: string; pairingCode: string; peerInfo: DeviceInfo | null; expiresAt: number }
  | { type: 'PAIR_APPROVED'; sessionCode: string; peerInfo: DeviceInfo | null }
  | { type: 'PAIR_DECLINED'; sessionCode: string; peerInfo: DeviceInfo | null }
  | { type: 'SIGNAL'; code: string; from: 'host' | 'guest'; payload: Record<string, unknown> }
  | { type: 'PEER_DISCONNECTED'; code: string }
  | { type: 'SESSION_CLOSED'; code: string }
  | { type: 'SESSION_EXPIRED'; code: string }
  | { type: 'ERROR'; code: string; message: string };

export class SignalingClient {
  private ws: WebSocket | null = null;
  private onEvent: (ev: SignalingEvent) => void;
  private onStateChange?: (connected: boolean) => void;

  constructor(
    onEvent: (ev: SignalingEvent) => void,
    onStateChange?: (connected: boolean) => void
  ) {
    this.onEvent = onEvent;
    this.onStateChange = onStateChange;
  }

  connect(url: string): Promise<void> {
    this.disconnect();
    return new Promise((resolve, reject) => {
      try {
        const ws = new WebSocket(url);
        this.ws = ws;
        let settled = false;
        const cleanupHandlers = () => {
          ws.onopen = null;
          ws.onerror = null;
          ws.onclose = null;
          ws.onmessage = null;
        };
        const timer = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanupHandlers();
          ws.close();
          if (this.ws === ws) this.ws = null;
          this.onStateChange?.(false);
          reject(new Error('Signaling server connection timed out. Use offline QR/manual pairing instead.'));
        }, 5000);

        ws.onopen = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          this.onStateChange?.(true);
          resolve();
        };
        ws.onerror = () => {
          window.clearTimeout(timer);
          this.onStateChange?.(false);
          if (!settled) {
            settled = true;
            reject(new Error('Cannot reach signaling server. Start it locally or use offline manual SDP pairing.'));
          }
        };
        ws.onclose = () => {
          window.clearTimeout(timer);
          this.onStateChange?.(false);
          if (!settled) {
            settled = true;
            reject(new Error('Signaling server connection closed before opening.'));
          }
        };
        ws.onmessage = (ev) => {
          try {
            const parsed = JSON.parse(String(ev.data)) as SignalingEvent;
            this.onEvent(parsed);
          } catch {
            // Ignore malformed server payload
          }
        };
      } catch (err) {
        reject(err instanceof Error ? err : new Error('Failed to open signaling WebSocket'));
      }
    });
  }

  send(msg: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  createSession(deviceInfo: DeviceInfo): void {
    this.send({ type: 'CREATE_SESSION', deviceInfo });
  }

  joinSession(code: string, deviceInfo: DeviceInfo, token?: string): void {
    this.send({ type: 'JOIN_SESSION', code, token, deviceInfo });
  }

  registerPeer(deviceInfo: DeviceInfo): void {
    this.send({ type: 'REGISTER_PEER', deviceInfo });
  }

  requestPair(targetDeviceId: string): void {
    this.send({ type: 'PAIR_REQUEST', targetDeviceId });
  }

  respondPair(sessionCode: string, accepted: boolean): void {
    this.send({ type: 'PAIR_RESPOND', sessionCode, accepted });
  }

  sendSignal(payload: Record<string, unknown>): void {
    this.send({ type: 'SIGNAL', payload });
  }

  closeSession(): void {
    this.send({ type: 'CLOSE_SESSION' });
  }

  disconnect(): void {
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      this.ws.onmessage = null;
      this.ws.close();
      this.ws = null;
      this.onStateChange?.(false);
    }
  }
}

/** Encode a compact SDP packet for offline QR/manual copy-paste pairing. */
export function encodeOfflinePacket(data: {
  sdp: RTCSessionDescriptionInit;
  device: DeviceInfo;
  role: 'offer' | 'answer';
}): string {
  const json = JSON.stringify(data);
  const bytes = new TextEncoder().encode(json);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return `DLP1:${btoa(bin)}`;
}

export function decodeOfflinePacket(
  text: string
): { sdp: RTCSessionDescriptionInit; device: DeviceInfo; role: 'offer' | 'answer' } | null {
  try {
    const trimmed = text.trim();
    const raw = trimmed.startsWith('DLP1:') ? trimmed.slice(5) : trimmed;
    const bin = atob(raw);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
      sdp?: RTCSessionDescriptionInit;
      device?: DeviceInfo;
      role?: 'offer' | 'answer';
    };
    if (
      !parsed.sdp?.sdp ||
      !parsed.sdp?.type ||
      !parsed.device?.deviceId ||
      (parsed.role !== 'offer' && parsed.role !== 'answer')
    ) {
      return null;
    }
    return { sdp: parsed.sdp, device: parsed.device, role: parsed.role };
  } catch {
    return null;
  }
}
