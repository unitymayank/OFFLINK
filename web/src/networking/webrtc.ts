import {
  BUFFERED_HIGH_WATER_BYTES,
  BUFFERED_LOW_WATER_BYTES,
  type DlpEnvelope,
  createDlpMessage,
  parseDlpMessage,
  type DlpMessageType,
  type DeviceInfo,
} from '../protocol/dlp';

export interface PeerCallbacks {
  onConnectionState: (state: RTCPeerConnectionState) => void;
  onChannelOpen: () => void;
  onChannelClose: () => void;
  onControlMessage: (msg: DlpEnvelope) => void;
  onBinaryFrame: (frame: ArrayBuffer) => void;
  onIceCandidate: (candidate: RTCIceCandidateInit) => void;
  onError: (message: string) => void;
}

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
];

/**
 * High-throughput WebRTC P2P transport using ordered SCTP DataChannels.
 * Strictly zero TURN relay by default so file data never passes through relays.
 */
export class DropLinkPeer {
  private pc: RTCPeerConnection;
  private controlChannel: RTCDataChannel | null = null;
  private dataChannel: RTCDataChannel | null = null;
  private callbacks: PeerCallbacks;
  private sessionId: string;
  private localDevice: DeviceInfo;

  constructor(sessionId: string, localDevice: DeviceInfo, callbacks: PeerCallbacks) {
    this.sessionId = sessionId;
    this.localDevice = localDevice;
    this.callbacks = callbacks;

    this.pc = new RTCPeerConnection({
      iceServers: DEFAULT_ICE_SERVERS,
      iceTransportPolicy: 'all',
      bundlePolicy: 'max-bundle',
    });

    this.pc.onconnectionstatechange = () => {
      const state = this.pc.connectionState;
      this.callbacks.onConnectionState(state);
      if (state === 'failed') {
        this.callbacks.onError(
          'WebRTC connection failed. Devices may be on isolated networks or behind a strict firewall. Try using a mobile hotspot.'
        );
      }
    };

    this.pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        this.callbacks.onIceCandidate(ev.candidate.toJSON());
      }
    };

    this.pc.ondatachannel = (ev) => {
      this.attachChannel(ev.channel);
    };
  }

  private attachChannel(ch: RTCDataChannel): void {
    if (ch.label === 'dlp-control') {
      this.controlChannel = ch;
      ch.onopen = () => this.maybeReady();
      ch.onclose = () => this.callbacks.onChannelClose();
      ch.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return;
        const parsed = parseDlpMessage(ev.data);
        if (!parsed.ok) {
          this.callbacks.onError(`Rejected malformed protocol message: ${parsed.error}`);
          return;
        }
        this.callbacks.onControlMessage(parsed.message);
      };
    } else if (ch.label === 'dlp-data') {
      this.dataChannel = ch;
      ch.binaryType = 'arraybuffer';
      ch.bufferedAmountLowThreshold = BUFFERED_LOW_WATER_BYTES;
      ch.onopen = () => this.maybeReady();
      ch.onclose = () => this.callbacks.onChannelClose();
      ch.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          this.callbacks.onBinaryFrame(ev.data);
        }
      };
    }
  }

  private maybeReady(): void {
    if (this.controlChannel?.readyState === 'open' && this.dataChannel?.readyState === 'open') {
      this.sendControl('DEVICE_INFO', { ...this.localDevice });
      this.callbacks.onChannelOpen();
    }
  }

  async createOffer(waitForIceComplete = false): Promise<RTCSessionDescriptionInit> {
    this.attachChannel(this.pc.createDataChannel('dlp-control', { ordered: true }));
    this.attachChannel(this.pc.createDataChannel('dlp-data', { ordered: true }));

    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    if (waitForIceComplete) {
      await this.waitForIceGathering();
    }
    return this.pc.localDescription!;
  }

  async acceptOfferAndCreateAnswer(
    offer: RTCSessionDescriptionInit,
    waitForIceComplete = false
  ): Promise<RTCSessionDescriptionInit> {
    await this.pc.setRemoteDescription(offer);
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    if (waitForIceComplete) {
      await this.waitForIceGathering();
    }
    return this.pc.localDescription!;
  }

  async setRemoteAnswer(answer: RTCSessionDescriptionInit): Promise<void> {
    await this.pc.setRemoteDescription(answer);
  }

  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    try {
      await this.pc.addIceCandidate(candidate);
    } catch {
      // Ignore late candidates after close
    }
  }

  private waitForIceGathering(timeoutMs = 3500): Promise<void> {
    if (this.pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const onChange = () => {
        if (this.pc.iceGatheringState === 'complete') {
          window.clearTimeout(timer);
          this.pc.removeEventListener('icegatheringstatechange', onChange);
          resolve();
        }
      };
      const timer = window.setTimeout(() => {
        this.pc.removeEventListener('icegatheringstatechange', onChange);
        resolve();
      }, timeoutMs);
      this.pc.addEventListener('icegatheringstatechange', onChange);
    });
  }

  sendControl(type: DlpMessageType, payload: Record<string, unknown>, receiverId?: string): void {
    if (this.controlChannel?.readyState !== 'open') return;
    const msg = createDlpMessage(type, this.sessionId, this.localDevice.deviceId, payload, receiverId);
    this.controlChannel.send(JSON.stringify(msg));
  }

  /**
   * Sends a raw binary DLP1 chunk frame with strict backpressure so RAM never spikes.
   */
  async sendBinaryWithBackpressure(frame: ArrayBuffer, isCancelled: () => boolean): Promise<void> {
    const ch = this.dataChannel;
    if (!ch || ch.readyState !== 'open') {
      throw new Error('Data channel is closed');
    }
    while (ch.bufferedAmount >= BUFFERED_HIGH_WATER_BYTES) {
      if (isCancelled()) return;
      if (ch.readyState !== 'open') throw new Error('Data channel closed during transfer');
      await new Promise<void>((resolve) => {
        const onLow = () => {
          window.clearTimeout(timer);
          ch.removeEventListener('bufferedamountlow', onLow);
          resolve();
        };
        const timer = window.setTimeout(() => {
          ch.removeEventListener('bufferedamountlow', onLow);
          resolve();
        }, 50);
        ch.addEventListener('bufferedamountlow', onLow);
      });
    }
    if (isCancelled()) return;
    if (ch.readyState !== 'open') throw new Error('Data channel closed during transfer');
    ch.send(frame);
  }

  close(): void {
    try {
      this.controlChannel?.close();
      this.dataChannel?.close();
      this.pc.close();
    } catch {
      // Ignore already closed
    }
  }
}
