import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  Copy,
  Download,
  File as FileIcon,
  FolderOpen,
  Home,
  Link2,
  Pause,
  Play,
  QrCode,
  Search,
  Send,
  Settings,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  BINARY_HEADER_BYTES,
  CHUNK_SIZE_BYTES,
  DLP_VERSION,
  type DeviceInfo,
  type DlpEnvelope,
  type FileManifestEntry,
  decodeChunkFrame,
  encodeChunkFrame,
  formatBytes,
  formatEta,
  formatSpeed,
  resolveDuplicateFileName,
  sanitizeRelativePath,
} from './protocol/dlp';
import { StreamingSha256 } from './crypto/sha256';
import {
  type LocalSettings,
  type TransferHistoryEntry,
  clearAllHistory,
  deleteHistoryEntry,
  getAllHistory,
  loadSettings,
  putHistoryEntry,
  saveSettings,
} from './storage/db';
import {
  SignalingClient,
  decodeOfflinePacket,
  encodeOfflinePacket,
} from './networking/signaling';
import { DropLinkPeer } from './networking/webrtc';
import { QrCodeView } from './components/QrCodeView';
import { QrScannerView } from './components/QrScannerView';

type Screen =
  | 'home'
  | 'send'
  | 'receive'
  | 'pair'
  | 'active'
  | 'complete'
  | 'history'
  | 'settings';

interface SelectedFileItem {
  id: string;
  file: File;
  relativePath: string;
}

interface IncomingOffer {
  transferId: string;
  senderId: string;
  senderName: string;
  senderPlatform: 'android' | 'web';
  files: FileManifestEntry[];
  totalBytes: number;
}

interface ActiveTransferState {
  transferId: string;
  direction: 'sent' | 'received';
  peerName: string;
  peerPlatform: 'android' | 'web';
  status: 'active' | 'paused' | 'verifying' | 'completed' | 'failed' | 'cancelled';
  totalBytes: number;
  transferredBytes: number;
  currentFileName: string;
  speedBytesPerSec: number;
  startedAt: number;
  durationMs: number;
  files: Array<{
    fileId: string;
    fileName: string;
    relativePath: string;
    fileSize: number;
    transferredBytes: number;
    verified?: boolean;
    sha256?: string;
    downloadUrl?: string;
  }>;
  errorMessage?: string;
}

interface ReceivingFileBuffer {
  entry: FileManifestEntry;
  fileName: string;
  hasher: StreamingSha256;
  writable: FileSystemWritableFileStream | null;
  chunks: BlobPart[];
  receivedBytes: number;
  expectedSha256?: string;
  completedBlob?: Blob;
  downloadUrl?: string;
}

export default function App() {
  const [settings, setSettings] = useState<LocalSettings>(() => loadSettings());
  const [screen, setScreen] = useState<Screen>('home');
  const [history, setHistory] = useState<TransferHistoryEntry[]>([]);
  const [banner, setBanner] = useState<{ kind: 'error' | 'info' | 'success'; text: string } | null>(null);

  // Connection & Pairing
  const [connState, setConnState] = useState<'disconnected' | 'connecting' | 'connected' | 'error'>('disconnected');
  const [remotePeer, setRemotePeer] = useState<DeviceInfo | null>(null);
  const [sessionId, setSessionId] = useState<string>(() => crypto.randomUUID());
  const [sessionCode, setSessionCode] = useState<string>('');
  const [joinCodeInput, setJoinCodeInput] = useState<string>('');
  const [offlineOfferText, setOfflineOfferText] = useState<string>('');
  const [offlineAnswerText, setOfflineAnswerText] = useState<string>('');
  const [offlinePasteInput, setOfflinePasteInput] = useState<string>('');
  const [isReceiving, setIsReceiving] = useState(false);

  // Simple Same-Wi-Fi Discovery & Code-Matching Pairing
  const [nearbyPeers, setNearbyPeers] = useState<DeviceInfo[]>([]);
  const [presenceOnline, setPresenceOnline] = useState(false);
  const [outgoingPair, setOutgoingPair] = useState<{
    sessionCode: string;
    pairingCode: string;
    peerName: string;
  } | null>(null);
  const [incomingPair, setIncomingPair] = useState<{
    sessionCode: string;
    pairingCode: string;
    peerName: string;
    peerPlatform: 'android' | 'web';
  } | null>(null);

  // File Selection & Transfer
  const [selectedFiles, setSelectedFiles] = useState<SelectedFileItem[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [incomingOffer, setIncomingOffer] = useState<IncomingOffer | null>(null);
  const [activeTransfer, setActiveTransfer] = useState<ActiveTransferState | null>(null);

  // History Filters
  const [historyFilter, setHistoryFilter] = useState<'all' | 'sent' | 'received'>('all');
  const [historySearch, setHistorySearch] = useState('');
  const [historyDate, setHistoryDate] = useState('');

  // Mutable refs for hot transfer loop (avoids React re-render overhead)
  const peerRef = useRef<DropLinkPeer | null>(null);
  const sigRef = useRef<SignalingClient | null>(null);
  const pausedRef = useRef(false);
  const cancelledRef = useRef(false);
  const receiveMapRef = useRef<Map<number, ReceivingFileBuffer>>(new Map());
  const usedNamesRef = useRef<Set<string>>(new Set());
  const activeOfferRef = useRef<IncomingOffer | null>(null);
  const speedWindowRef = useRef<{ ts: number; bytes: number }>({ ts: Date.now(), bytes: 0 });
  const selectedFilesRef = useRef<SelectedFileItem[]>(selectedFiles);
  const remotePeerRef = useRef<DeviceInfo | null>(remotePeer);
  const createdObjectUrlsRef = useRef<Set<string>>(new Set());
  const runSendLoopRef = useRef<(transferId: string) => Promise<void>>(async () => {});

  useEffect(() => {
    selectedFilesRef.current = selectedFiles;
  }, [selectedFiles]);

  useEffect(() => {
    remotePeerRef.current = remotePeer;
  }, [remotePeer]);

  const revokeObjectUrls = useCallback(() => {
    for (const url of createdObjectUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    createdObjectUrlsRef.current.clear();
  }, []);

  useEffect(() => {
    return () => {
      revokeObjectUrls();
    };
  }, [revokeObjectUrls]);

  const localDevice: DeviceInfo = useMemo(
    () => ({
      deviceId: settings.deviceId,
      deviceName: settings.deviceName,
      platform: 'web',
      protocolVersion: DLP_VERSION,
    }),
    [settings.deviceId, settings.deviceName]
  );

  const fsAccessSupported = typeof window !== 'undefined' && 'showSaveFilePicker' in window;

  useEffect(() => {
    void getAllHistory().then(setHistory);
  }, []);

  const showMessage = useCallback((kind: 'error' | 'info' | 'success', text: string) => {
    setBanner({ kind, text });
  }, []);

  const persistHistory = useCallback(async (entry: TransferHistoryEntry) => {
    await putHistoryEntry(entry);
    const updated = await getAllHistory();
    setHistory(updated);
  }, []);

  // ---------- Cleanup active peer ----------
  const disconnectPeer = useCallback(() => {
    cancelledRef.current = true;
    for (const buf of receiveMapRef.current.values()) {
      void buf.writable?.abort().catch(() => {});
    }
    receiveMapRef.current.clear();
    revokeObjectUrls();
    peerRef.current?.close();
    peerRef.current = null;
    sigRef.current?.closeSession();
    sigRef.current?.disconnect();
    sigRef.current = null;
    setConnState('disconnected');
    setRemotePeer(null);
    setSessionCode('');
    setIsReceiving(false);
    setIncomingOffer(null);
  }, [revokeObjectUrls]);

  // ---------- Handle incoming control messages ----------
  const handleControlMessage = useCallback(
    async (msg: DlpEnvelope) => {
      switch (msg.type) {
        case 'DEVICE_INFO': {
          const info = msg.payload as unknown as DeviceInfo;
          if (info?.deviceId) {
            setRemotePeer(info);
            setConnState('connected');
            showMessage('success', `Connected directly to ${info.deviceName}`);
          }
          break;
        }
        case 'TRANSFER_OFFER': {
          const payload = msg.payload as unknown as {
            transferId: string;
            files: FileManifestEntry[];
            totalBytes: number;
            senderName?: string;
            senderPlatform?: 'android' | 'web';
          };
          const offer: IncomingOffer = {
            transferId: payload.transferId,
            senderId: msg.senderId,
            senderName: payload.senderName || remotePeerRef.current?.deviceName || 'Peer device',
            senderPlatform: payload.senderPlatform || remotePeerRef.current?.platform || 'android',
            files: payload.files,
            totalBytes: payload.totalBytes,
          };
          setIncomingOffer(offer);
          activeOfferRef.current = offer;
          setScreen('receive');
          showMessage('info', `Incoming transfer request: ${offer.files.length} file(s), ${formatBytes(offer.totalBytes)}`);
          break;
        }
        case 'TRANSFER_REJECT': {
          cancelledRef.current = true;
          showMessage('info', 'The receiver declined the transfer.');
          setActiveTransfer((prev) => (prev ? { ...prev, status: 'cancelled' } : null));
          break;
        }
        case 'TRANSFER_ACCEPT': {
          const transferId = String(msg.payload.transferId ?? '');
          void runSendLoopRef.current(transferId);
          break;
        }
        case 'TRANSFER_PAUSE': {
          pausedRef.current = true;
          setActiveTransfer((prev) => (prev ? { ...prev, status: 'paused' } : null));
          break;
        }
        case 'TRANSFER_RESUME': {
          pausedRef.current = false;
          setActiveTransfer((prev) => (prev ? { ...prev, status: 'active' } : null));
          break;
        }
        case 'TRANSFER_CANCEL': {
          cancelledRef.current = true;
          for (const buf of receiveMapRef.current.values()) {
            await buf.writable?.abort().catch(() => {});
          }
          receiveMapRef.current.clear();
          revokeObjectUrls();
          setActiveTransfer((prev) => (prev ? { ...prev, status: 'cancelled' } : null));
          showMessage('info', 'Transfer cancelled.');
          break;
        }
        case 'TRANSFER_VERIFY': {
          const { fileIndex, sha256 } = msg.payload as { fileIndex: number; sha256: string };
          const buf = receiveMapRef.current.get(fileIndex);
          if (!buf) return;
          buf.expectedSha256 = sha256;
          const actual = buf.hasher.digestHex();
          const verified = actual === sha256;
          if (buf.writable) {
            await buf.writable.close();
          } else {
            const blob = new Blob(buf.chunks, { type: buf.entry.mimeType || 'application/octet-stream' });
            buf.completedBlob = blob;
            buf.downloadUrl = URL.createObjectURL(blob);
            createdObjectUrlsRef.current.add(buf.downloadUrl);
            buf.chunks = []; // Release chunk references immediately
          }
          peerRef.current?.sendControl('TRANSFER_VERIFY', {
            transferId: activeOfferRef.current?.transferId,
            fileIndex,
            verified,
            actualSha256: actual,
          });
          setActiveTransfer((prev) => {
            if (!prev) return null;
            const nextFiles = prev.files.map((f, idx) =>
              idx === fileIndex ? { ...f, verified, sha256: actual, downloadUrl: buf.downloadUrl } : f
            );
            return { ...prev, files: nextFiles };
          });
          if (!verified) {
            showMessage('error', `SHA-256 verification failed for ${buf.fileName}. File may be corrupted.`);
          }
          break;
        }
        case 'TRANSFER_COMPLETE': {
          const offer = activeOfferRef.current;
          setActiveTransfer((prev) => {
            if (!prev) return null;
            const durationMs = Date.now() - prev.startedAt;
            const allVerified = prev.files.every((f) => f.verified !== false);
            const finalStatus = allVerified ? 'completed' : 'failed';
            void persistHistory({
              transferId: prev.transferId,
              peerName: prev.peerName,
              peerPlatform: prev.peerPlatform,
              direction: 'received',
              status: finalStatus,
              totalBytes: prev.totalBytes,
              transferredBytes: prev.transferredBytes,
              durationMs,
              createdAt: prev.startedAt,
              completedAt: Date.now(),
              files: prev.files.map((f) => ({
                fileId: f.fileId,
                fileName: f.fileName,
                relativePath: f.relativePath,
                mimeType: offer?.files.find((of) => of.fileId === f.fileId)?.mimeType ?? 'application/octet-stream',
                fileSize: f.fileSize,
                sha256: f.sha256,
                verified: f.verified,
              })),
            });
            return { ...prev, status: finalStatus, durationMs };
          });
          setScreen('complete');
          break;
        }
        case 'TRANSFER_ERROR': {
          showMessage('error', String(msg.payload.message ?? 'Transfer error'));
          break;
        }
        case 'SESSION_CLOSE': {
          disconnectPeer();
          showMessage('info', 'Remote peer closed the session.');
          break;
        }
        default:
          break;
      }
    },
    [disconnectPeer, persistHistory, revokeObjectUrls, showMessage]
  );

  // ---------- Handle incoming binary DLP1 chunk frames ----------
  const handleBinaryFrame = useCallback(async (frame: ArrayBuffer) => {
    const decoded = decodeChunkFrame(frame);
    if (!decoded) return;
    const buf = receiveMapRef.current.get(decoded.fileIndex);
    if (!buf) return;

    buf.hasher.update(decoded.payload);
    if (buf.writable) {
      await buf.writable.write(decoded.payload.slice());
    } else {
      // Copy slice so underlying frame buffer can be GC'd cleanly
      buf.chunks.push(decoded.payload.slice());
    }
    buf.receivedBytes += decoded.payloadLength;

    const now = Date.now();
    const dt = (now - speedWindowRef.current.ts) / 1000;
    let speed = 0;
    if (dt >= 0.25) {
      speed = (buf.receivedBytes - speedWindowRef.current.bytes) / dt;
      speedWindowRef.current = { ts: now, bytes: buf.receivedBytes };
    }

    setActiveTransfer((prev) => {
      if (!prev) return null;
      const nextFiles = prev.files.map((f, idx) =>
        idx === decoded.fileIndex ? { ...f, transferredBytes: buf.receivedBytes } : f
      );
      const totalDone = nextFiles.reduce((s, f) => s + f.transferredBytes, 0);
      return {
        ...prev,
        currentFileName: buf.fileName,
        transferredBytes: totalDone,
        speedBytesPerSec: speed > 0 ? speed : prev.speedBytesPerSec,
        files: nextFiles,
      };
    });
  }, []);

  // ---------- Create DropLinkPeer instance ----------
  const ensurePeer = useCallback(
    (sid: string) => {
      peerRef.current?.close();
      const peer = new DropLinkPeer(sid, localDevice, {
        onConnectionState: (st) => {
          if (st === 'connected') setConnState('connected');
          else if (st === 'connecting' || st === 'new') setConnState('connecting');
          else if (st === 'failed') setConnState('error');
          else setConnState('disconnected');
        },
        onChannelOpen: () => {
          setConnState('connected');
        },
        onChannelClose: () => {
          setConnState('disconnected');
        },
        onControlMessage: (m) => void handleControlMessage(m),
        onBinaryFrame: (f) => void handleBinaryFrame(f),
        onIceCandidate: (candidate) => {
          sigRef.current?.sendSignal({ kind: 'ice', candidate });
        },
        onError: (message) => showMessage('error', message),
      });
      peerRef.current = peer;
      return peer;
    },
    [handleBinaryFrame, handleControlMessage, localDevice, showMessage]
  );

  // ---------- Start Hosting via Signaling Server ----------
  const startSignalingHost = async () => {
    setBanner(null);
    const sid = crypto.randomUUID();
    setSessionId(sid);
    setConnState('connecting');
    setIsReceiving(true);
    const sig = new SignalingClient(async (ev) => {
      if (ev.type === 'SESSION_CREATED') {
        setSessionCode(ev.code);
        showMessage('info', `Ready to pair. Share code ${ev.code} or scan QR.`);
      } else if (ev.type === 'PEER_JOINED') {
        if (ev.peerInfo) setRemotePeer(ev.peerInfo);
        const peer = ensurePeer(sid);
        const offer = await peer.createOffer(false);
        sig.sendSignal({ kind: 'offer', sdp: offer });
      } else if (ev.type === 'SIGNAL') {
        if (ev.payload.kind === 'answer') {
          await peerRef.current?.setRemoteAnswer(ev.payload.sdp as RTCSessionDescriptionInit);
        } else if (ev.payload.kind === 'ice') {
          await peerRef.current?.addIceCandidate(ev.payload.candidate as RTCIceCandidateInit);
        }
      } else if (ev.type === 'ERROR') {
        showMessage('error', ev.message);
      }
    });
    sigRef.current = sig;
    try {
      await sig.connect(settings.signalingUrl);
      sig.createSession(localDevice);
    } catch {
      const bytes = new Uint32Array(1);
      crypto.getRandomValues(bytes);
      const localPin = String(100000 + (bytes[0] % 900000));
      setSessionCode(localPin);
      try {
        const peer = ensurePeer(sid);
        const sdp = await peer.createOffer(true);
        const packet = encodeOfflinePacket({ role: 'offer', sdp, device: localDevice });
        setOfflineOfferText(packet);
      } catch {
        // Keep the generated 6-digit PIN and QR visible even if WebRTC offer creation fails
      }
      setConnState('disconnected');
      showMessage(
        'info',
        `Signaling server offline — generated 6-digit PIN ${localPin} and offline QR code. Copy the offline offer or start signaling server for automatic Wi-Fi pairing.`
      );
    }
  };

  // ---------- Join Session via Signaling Code ----------
  const joinSignalingSession = async (code: string) => {
    const clean = code.trim().toUpperCase();
    if (!clean) {
      showMessage('error', 'Enter a 6-character session code first.');
      return;
    }
    setBanner(null);
    setConnState('connecting');
    const peer = ensurePeer(sessionId);
    const sig = new SignalingClient(async (ev) => {
      if (ev.type === 'SESSION_JOINED') {
        setSessionCode(ev.code);
        if (ev.peerInfo) setRemotePeer(ev.peerInfo);
      } else if (ev.type === 'SIGNAL') {
        if (ev.payload.kind === 'offer') {
          const answer = await peer.acceptOfferAndCreateAnswer(ev.payload.sdp as RTCSessionDescriptionInit, false);
          sig.sendSignal({ kind: 'answer', sdp: answer });
        } else if (ev.payload.kind === 'ice') {
          await peer.addIceCandidate(ev.payload.candidate as RTCIceCandidateInit);
        }
      } else if (ev.type === 'ERROR') {
        showMessage('error', ev.message);
        setConnState('error');
      }
    });
    sigRef.current = sig;
    try {
      await sig.connect(settings.signalingUrl);
      sig.joinSession(clean, localDevice);
    } catch (err) {
      setConnState('disconnected');
      showMessage('error', err instanceof Error ? err.message : 'Signaling unavailable');
    }
  };

  // ---------- Offline Manual / QR Offer & Answer ----------
  const generateOfflineOffer = async () => {
    setBanner(null);
    const sid = crypto.randomUUID();
    setSessionId(sid);
    setConnState('connecting');
    const peer = ensurePeer(sid);
    const sdp = await peer.createOffer(true);
    const packet = encodeOfflinePacket({ role: 'offer', sdp, device: localDevice });
    setOfflineOfferText(packet);
    showMessage('info', 'Offline offer generated. Copy it to the other device and paste its Answer back here.');
  };

  const applyOfflinePacket = async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (/^[A-Z2-9]{6}$/i.test(trimmed)) {
      await joinSignalingSession(trimmed);
      return;
    }
    const packet = decodeOfflinePacket(trimmed);
    if (!packet) {
      showMessage('error', 'Invalid pairing code or DLP1 SDP packet.');
      return;
    }
    if (packet.role === 'offer') {
      const peer = ensurePeer(sessionId);
      setRemotePeer(packet.device);
      setConnState('connecting');
      const answerSdp = await peer.acceptOfferAndCreateAnswer(packet.sdp, true);
      const answerPacket = encodeOfflinePacket({ role: 'answer', sdp: answerSdp, device: localDevice });
      setOfflineAnswerText(answerPacket);
      showMessage('success', 'Answer created. Copy and send the Answer back to the sender device.');
    } else {
      setRemotePeer(packet.device);
      await peerRef.current?.setRemoteAnswer(packet.sdp);
      showMessage('info', 'Applying peer answer — establishing direct WebRTC channel...');
    }
  };

  // ---------- Accept / Reject Incoming Transfer ----------
  const acceptIncomingTransfer = async () => {
    const offer = incomingOffer;
    if (!offer) return;
    pausedRef.current = false;
    cancelledRef.current = false;
    for (const buf of receiveMapRef.current.values()) {
      await buf.writable?.abort().catch(() => {});
    }
    receiveMapRef.current.clear();
    revokeObjectUrls();
    usedNamesRef.current.clear();
    const fileStates: ActiveTransferState['files'] = [];

    for (const f of offer.files) {
      const safeName = resolveDuplicateFileName(f.fileName, usedNamesRef.current);
      let writable: FileSystemWritableFileStream | null = null;
      if (settings.useFileSystemAccess && fsAccessSupported) {
        try {
          const handle = await (window as unknown as {
            showSaveFilePicker: (opts: { suggestedName: string }) => Promise<FileSystemFileHandle>;
          }).showSaveFilePicker({ suggestedName: safeName });
          writable = await handle.createWritable();
        } catch {
          writable = null; // User cancelled picker -> fallback to Blob
        }
      }
      receiveMapRef.current.set(f.fileIndex, {
        entry: f,
        fileName: safeName,
        hasher: new StreamingSha256(),
        writable,
        chunks: [],
        receivedBytes: 0,
      });
      fileStates.push({
        fileId: f.fileId,
        fileName: safeName,
        relativePath: f.relativePath,
        fileSize: f.fileSize,
        transferredBytes: 0,
      });
    }

    speedWindowRef.current = { ts: Date.now(), bytes: 0 };
    setActiveTransfer({
      transferId: offer.transferId,
      direction: 'received',
      peerName: offer.senderName,
      peerPlatform: offer.senderPlatform,
      status: 'active',
      totalBytes: offer.totalBytes,
      transferredBytes: 0,
      currentFileName: fileStates[0]?.fileName ?? '',
      speedBytesPerSec: 0,
      startedAt: Date.now(),
      durationMs: 0,
      files: fileStates,
    });
    setIncomingOffer(null);
    setScreen('active');
    peerRef.current?.sendControl('TRANSFER_ACCEPT', { transferId: offer.transferId });
  };

  const rejectIncomingTransfer = () => {
    if (!incomingOffer) return;
    peerRef.current?.sendControl('TRANSFER_REJECT', { transferId: incomingOffer.transferId });
    setIncomingOffer(null);
    showMessage('info', 'Incoming transfer rejected.');
  };

  // ---------- Streaming Send Loop (Flat RAM, Backpressure, SHA-256) ----------
  const runSendLoop = async (transferId: string) => {
    const peer = peerRef.current;
    const filesToSend = selectedFilesRef.current;
    const currentRemotePeer = remotePeerRef.current;
    if (!peer || filesToSend.length === 0) return;

    pausedRef.current = false;
    cancelledRef.current = false;
    const totalBytes = filesToSend.reduce((s, item) => s + item.file.size, 0);
    const startedAt = Date.now();
    speedWindowRef.current = { ts: startedAt, bytes: 0 };

    const fileStates: ActiveTransferState['files'] = filesToSend.map((item) => ({
      fileId: item.id,
      fileName: item.file.name,
      relativePath: item.relativePath,
      fileSize: item.file.size,
      transferredBytes: 0,
    }));

    setActiveTransfer({
      transferId,
      direction: 'sent',
      peerName: currentRemotePeer?.deviceName ?? 'Peer device',
      peerPlatform: currentRemotePeer?.platform ?? 'android',
      status: 'active',
      totalBytes,
      transferredBytes: 0,
      currentFileName: filesToSend[0].file.name,
      speedBytesPerSec: 0,
      startedAt,
      durationMs: 0,
      files: fileStates,
    });
    setScreen('active');

    peer.sendControl('TRANSFER_START', { transferId });

    // Reusable single frame buffer keeps GC flat even across multi-GB transfers
    const frameBuf = new ArrayBuffer(BINARY_HEADER_BYTES + CHUNK_SIZE_BYTES);
    let cumulativeSent = 0;

    try {
      for (let fileIndex = 0; fileIndex < filesToSend.length; fileIndex++) {
        if (cancelledRef.current) break;
        const { file, id, relativePath } = filesToSend[fileIndex];
        const hasher = new StreamingSha256();
        let offset = 0;

        peer.sendControl('FILE_METADATA', {
          transferId,
          fileId: id,
          fileIndex,
          fileName: file.name,
          relativePath,
          mimeType: file.type || 'application/octet-stream',
          fileSize: file.size,
          chunkSize: CHUNK_SIZE_BYTES,
        });

        while (offset < file.size) {
          if (cancelledRef.current) break;
          while (pausedRef.current && !cancelledRef.current) {
            await new Promise((r) => window.setTimeout(r, 120));
          }
          if (cancelledRef.current) break;

          const end = Math.min(offset + CHUNK_SIZE_BYTES, file.size);
          const slice = await file.slice(offset, end).arrayBuffer();
          const chunk = new Uint8Array(slice);
          hasher.update(chunk);

          const isLast = end >= file.size;
          const packed = encodeChunkFrame(fileIndex, offset, chunk, isLast, frameBuf);
          await peer.sendBinaryWithBackpressure(packed, () => cancelledRef.current);

          offset = end;
          cumulativeSent += chunk.byteLength;

          const now = Date.now();
          const dt = (now - speedWindowRef.current.ts) / 1000;
          let speed = 0;
          if (dt >= 0.2 || isLast) {
            speed = dt > 0 ? (cumulativeSent - speedWindowRef.current.bytes) / dt : 0;
            speedWindowRef.current = { ts: now, bytes: cumulativeSent };
            setActiveTransfer((prev) => {
              if (!prev) return null;
              const nextFiles = prev.files.map((f, idx) =>
                idx === fileIndex ? { ...f, transferredBytes: offset } : f
              );
              return {
                ...prev,
                currentFileName: file.name,
                transferredBytes: cumulativeSent,
                speedBytesPerSec: speed > 0 ? speed : prev.speedBytesPerSec,
                files: nextFiles,
              };
            });
          }
        }

        if (cancelledRef.current) break;
        const sha256 = hasher.digestHex();
        peer.sendControl('TRANSFER_VERIFY', { transferId, fileIndex, sha256 });
        setActiveTransfer((prev) => {
          if (!prev) return null;
          const nextFiles = prev.files.map((f, idx) =>
            idx === fileIndex ? { ...f, transferredBytes: file.size, sha256, verified: true } : f
          );
          return { ...prev, files: nextFiles };
        });
      }

      if (cancelledRef.current) {
        setActiveTransfer((prev) => (prev ? { ...prev, status: 'cancelled' } : null));
        return;
      }

      const durationMs = Date.now() - startedAt;
      peer.sendControl('TRANSFER_COMPLETE', { transferId, durationMs, totalBytes });
      setActiveTransfer((prev) => (prev ? { ...prev, status: 'completed', durationMs } : null));
      await persistHistory({
        transferId,
        peerName: currentRemotePeer?.deviceName ?? 'Peer device',
        peerPlatform: currentRemotePeer?.platform ?? 'android',
        direction: 'sent',
        status: 'completed',
        totalBytes,
        transferredBytes: totalBytes,
        durationMs,
        createdAt: startedAt,
        completedAt: Date.now(),
        files: filesToSend.map((s) => ({
          fileId: s.id,
          fileName: s.file.name,
          relativePath: s.relativePath,
          mimeType: s.file.type || 'application/octet-stream',
          fileSize: s.file.size,
          verified: true,
        })),
      });
      setScreen('complete');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Transfer failed unexpectedly';
      showMessage('error', msg);
      setActiveTransfer((prev) => (prev ? { ...prev, status: 'failed', errorMessage: msg } : null));
    }
  };
  runSendLoopRef.current = runSendLoop;

  const offerSelectedFiles = () => {
    if (selectedFiles.length === 0) {
      showMessage('error', 'Select at least one file before starting a transfer.');
      return;
    }
    if (connState !== 'connected' || !peerRef.current) {
      showMessage('error', 'Connect to a receiver device first via QR or pairing code.');
      setScreen('pair');
      return;
    }
    const transferId = crypto.randomUUID();
    const files: FileManifestEntry[] = selectedFiles.map((item, idx) => ({
      fileId: item.id,
      fileIndex: idx,
      fileName: item.file.name,
      relativePath: item.relativePath,
      mimeType: item.file.type || 'application/octet-stream',
      fileSize: item.file.size,
      chunkSize: CHUNK_SIZE_BYTES,
      totalChunks: Math.ceil(item.file.size / CHUNK_SIZE_BYTES) || 1,
    }));
    const totalBytes = files.reduce((s, f) => s + f.fileSize, 0);
    peerRef.current.sendControl('TRANSFER_OFFER', {
      transferId,
      senderName: localDevice.deviceName,
      senderPlatform: localDevice.platform,
      files,
      totalBytes,
    });
    showMessage('info', 'Waiting for receiver to approve the transfer...');
  };

  const addFiles = (fileList: FileList | null) => {
    if (!fileList) return;
    const next: SelectedFileItem[] = [];
    for (let i = 0; i < fileList.length; i++) {
      const f = fileList[i];
      const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
      next.push({ id: crypto.randomUUID(), file: f, relativePath: sanitizeRelativePath(rel) });
    }
    setSelectedFiles((prev) => [...prev, ...next]);
  };

  const formatPairCode = (code: string) =>
    code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;

  const connectNearbyPresence = useCallback(async (silent = false) => {
    const sig = new SignalingClient(
      async (ev) => {
        if (ev.type === 'PEERS_UPDATED') {
          setNearbyPeers(ev.peers);
        } else if (ev.type === 'PAIR_CODE_ISSUED') {
          setSessionCode(ev.sessionCode);
          setOutgoingPair({
            sessionCode: ev.sessionCode,
            pairingCode: ev.pairingCode,
            peerName: ev.peerInfo?.deviceName ?? 'Nearby device',
          });
        } else if (ev.type === 'PAIR_REQUEST') {
          setSessionCode(ev.sessionCode);
          setIncomingPair({
            sessionCode: ev.sessionCode,
            pairingCode: ev.pairingCode,
            peerName: ev.peerInfo?.deviceName ?? 'Nearby device',
            peerPlatform: ev.peerInfo?.platform ?? 'android',
          });
        } else if (ev.type === 'PAIR_DECLINED') {
          setOutgoingPair(null);
          showMessage('info', `${ev.peerInfo?.deviceName ?? 'Other user'} declined the pairing request.`);
        } else if (ev.type === 'PAIR_APPROVED') {
          const isHost = outgoingPairRef.current !== null;
          setOutgoingPair(null);
          setIncomingPair(null);
          if (ev.peerInfo) setRemotePeer(ev.peerInfo);
          setConnState('connecting');
          const peer = ensurePeer(ev.sessionCode);
          if (isHost) {
            const offer = await peer.createOffer(false);
            sig.sendSignal({ kind: 'offer', sdp: offer });
          }
          showMessage('success', `Paired with ${ev.peerInfo?.deviceName ?? 'device'}! Connecting directly...`);
        } else if (ev.type === 'SIGNAL') {
          if (ev.payload.kind === 'offer') {
            const answer = await peerRef.current?.acceptOfferAndCreateAnswer(
              ev.payload.sdp as RTCSessionDescriptionInit,
              false
            );
            if (answer) sig.sendSignal({ kind: 'answer', sdp: answer });
          } else if (ev.payload.kind === 'answer') {
            await peerRef.current?.setRemoteAnswer(ev.payload.sdp as RTCSessionDescriptionInit);
          } else if (ev.payload.kind === 'ice') {
            await peerRef.current?.addIceCandidate(ev.payload.candidate as RTCIceCandidateInit);
          }
        } else if (ev.type === 'ERROR' && !silent) {
          showMessage('error', ev.message);
        }
      },
      (connected) => setPresenceOnline(connected)
    );
    sigRef.current = sig;
    try {
      await sig.connect(settings.signalingUrl);
      sig.registerPeer(localDevice);
    } catch {
      setPresenceOnline(false);
      if (!silent) {
        showMessage('info', 'Wi-Fi discovery server is offline. You can still pair with QR or manual code.');
      }
    }
  }, [ensurePeer, localDevice, settings.signalingUrl, showMessage]);

  const outgoingPairRef = useRef(outgoingPair);
  useEffect(() => {
    outgoingPairRef.current = outgoingPair;
  }, [outgoingPair]);

  useEffect(() => {
    void connectNearbyPresence(true);
  }, []);

  const requestPairWithPeer = (peer: DeviceInfo) => {
    if (!sigRef.current || !presenceOnline) {
      showMessage('error', 'Not connected to the Wi-Fi discovery server.');
      return;
    }
    sigRef.current.requestPair(peer.deviceId);
  };

  const respondToIncomingPair = (accepted: boolean) => {
    if (!incomingPair || !sigRef.current) return;
    sigRef.current.respondPair(incomingPair.sessionCode, accepted);
    if (!accepted) {
      setIncomingPair(null);
      showMessage('info', 'Pairing declined.');
    }
  };

  const filteredHistory = useMemo(() => {
    return history.filter((item) => {
      if (historyFilter !== 'all' && item.direction !== historyFilter) return false;
      if (historySearch.trim()) {
        const q = historySearch.toLowerCase();
        const matchPeer = item.peerName.toLowerCase().includes(q);
        const matchFile = item.files.some((f) => f.fileName.toLowerCase().includes(q));
        if (!matchPeer && !matchFile) return false;
      }
      if (historyDate) {
        const itemDate = new Date(item.createdAt).toISOString().slice(0, 10);
        if (itemDate !== historyDate) return false;
      }
      return true;
    });
  }, [history, historyDate, historyFilter, historySearch]);

  const totalSelectedSize = useMemo(
    () => selectedFiles.reduce((s, f) => s + f.file.size, 0),
    [selectedFiles]
  );

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showMessage('success', `${label} copied to clipboard.`);
    } catch {
      showMessage('error', 'Clipboard access denied. Select and copy manually.');
    }
  };

  return (
    <div className="app-shell">
      {/* Liquid Glass Top Navigation Chrome */}
      <header className="top-bar glass">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <Link2 size={18} />
          </div>
          <span>DropLink</span>
        </div>

        <div className="row-actions">
          <span className="status-pill" aria-live="polite">
            <span className={`status-dot ${connState}`} />
            {connState === 'connected' && remotePeer
              ? remotePeer.deviceName
              : connState === 'connecting'
                ? 'Connecting…'
                : connState === 'error'
                  ? 'Connection error'
                  : 'Ready locally'}
          </span>
        </div>
      </header>

      <main className="main-container">
        {banner && (
          <div className={`banner ${banner.kind}`} role="alert">
            <span>{banner.text}</span>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              aria-label="Dismiss message"
              onClick={() => setBanner(null)}
            >
              <X size={16} />
            </button>
          </div>
        )}

        {outgoingPair && (
          <section className="content-card" role="status" style={{ marginBottom: 16, textAlign: 'center', border: '1.5px solid var(--color-primary)' }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--color-primary)', marginBottom: 4 }}>
              Waiting for {outgoingPair.peerName} to confirm
            </div>
            <div style={{ fontSize: 34, fontWeight: 700, letterSpacing: '0.12em', fontVariantNumeric: 'tabular-nums', margin: '8px 0' }}>
              {formatPairCode(outgoingPair.pairingCode)}
            </div>
            <p style={{ margin: '0 0 12px', fontSize: 13, color: 'var(--text-secondary)' }}>
              Match this code with the notification on <strong>{outgoingPair.peerName}</strong>.
            </p>
            <button type="button" className="btn" onClick={() => setOutgoingPair(null)}>
              Cancel
            </button>
          </section>
        )}

        {incomingPair && (
          <section className="content-card" role="alertdialog" aria-label="Pairing request" style={{ marginBottom: 16, textAlign: 'center', border: '1.5px solid var(--color-success)' }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--color-success)', marginBottom: 4 }}>
              {incomingPair.peerName} ({incomingPair.peerPlatform}) wants to pair
            </div>
            <div style={{ fontSize: 34, fontWeight: 700, letterSpacing: '0.12em', fontVariantNumeric: 'tabular-nums', margin: '8px 0' }}>
              {formatPairCode(incomingPair.pairingCode)}
            </div>
            <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--text-secondary)' }}>
              Confirm this code matches the other device, then tap Pair.
            </p>
            <div className="row-actions" style={{ justifyContent: 'center' }}>
              <button type="button" className="btn btn-primary" onClick={() => respondToIncomingPair(true)}>
                Pair
              </button>
              <button type="button" className="btn btn-danger" onClick={() => respondToIncomingPair(false)}>
                Decline
              </button>
            </div>
          </section>
        )}

        {/* ---------- SCREEN 1: HOME ---------- */}
        {screen === 'home' && (
          <>
            <div className="page-header">
              <div>
                <h1 className="page-title">DropLink</h1>
                <p className="page-subtitle">
                  You are visible as <strong>{localDevice.deviceName}</strong>
                </p>
              </div>
              {activeTransfer && (activeTransfer.status === 'active' || activeTransfer.status === 'paused') && (
                <button type="button" className="btn btn-primary" onClick={() => setScreen('active')}>
                  View Active Transfer
                </button>
              )}
            </div>

            <section className="content-card" style={{ marginBottom: 16 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                <h2 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>People on your Wi-Fi</h2>
                <button type="button" className="btn btn-ghost" onClick={() => void connectNearbyPresence(false)}>
                  {presenceOnline ? 'Refresh' : 'Connect Wi-Fi'}
                </button>
              </div>

              {nearbyPeers.length === 0 ? (
                <div className="empty-state" style={{ padding: '24px 12px' }}>
                  <h3>{presenceOnline ? 'Looking for nearby devices…' : 'Not connected to Wi-Fi discovery yet'}</h3>
                  <p>
                    {presenceOnline
                      ? 'Open DropLink on another device on the same Wi-Fi to see it here.'
                      : 'Tap Connect Wi-Fi above (or use Send / QR Connect for manual pairing).'}
                  </p>
                  {!presenceOnline && (
                    <button type="button" className="btn btn-primary" onClick={() => void connectNearbyPresence(false)}>
                      Connect Wi-Fi
                    </button>
                  )}
                </div>
              ) : (
                <div className="action-grid" style={{ marginBottom: 0 }}>
                  {nearbyPeers.map((peer) => (
                    <button
                      key={peer.deviceId}
                      type="button"
                      className="action-tile"
                      onClick={() => requestPairWithPeer(peer)}
                    >
                      <div className="action-tile-icon">
                        <Link2 size={20} />
                      </div>
                      <span className="action-tile-title">{peer.deviceName}</span>
                      <span className="action-tile-desc">
                        {peer.platform === 'android' ? 'Android' : 'Browser'} · Tap to pair with code
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </section>

            <div className="action-grid">
              <button type="button" className="action-tile" onClick={() => setScreen('send')}>
                <div className="action-tile-icon">
                  <Send size={22} />
                </div>
                <span className="action-tile-title">Send Files</span>
                <span className="action-tile-desc">Pick files or folders to share</span>
              </button>

              <button type="button" className="action-tile" onClick={() => setScreen('receive')}>
                <div className="action-tile-icon green">
                  <Download size={22} />
                </div>
                <span className="action-tile-title">Receive Files</span>
                <span className="action-tile-desc">Approve incoming transfers</span>
              </button>

              <button type="button" className="action-tile" onClick={() => setScreen('pair')}>
                <div className="action-tile-icon amber">
                  <QrCode size={22} />
                </div>
                <span className="action-tile-title">QR / Manual Pair</span>
                <span className="action-tile-desc">Optional offline fallback</span>
              </button>
            </div>

            <section className="content-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                <h2 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>Recent Transfers</h2>
                <button type="button" className="btn btn-ghost" onClick={() => setScreen('history')}>
                  View History
                </button>
              </div>
              {history.length === 0 ? (
                <div className="empty-state">
                  <Clock size={28} />
                  <h3>No transfers yet</h3>
                  <p>Pair with an Android phone or another browser to start sending directly.</p>
                  <button type="button" className="btn btn-primary" onClick={() => setScreen('pair')}>
                    QR Connect
                  </button>
                </div>
              ) : (
                <div className="list-group">
                  {history.slice(0, 5).map((item) => (
                    <div key={item.transferId} className="list-row">
                      <div className="list-row-main">
                        <div className="list-row-title">
                          {item.files[0]?.fileName ?? 'Transfer'}
                          {item.files.length > 1 ? ` +${item.files.length - 1} more` : ''}
                        </div>
                        <div className="list-row-meta">
                          {item.direction === 'sent' ? 'Sent to' : 'Received from'} {item.peerName} · {formatBytes(item.totalBytes)}
                        </div>
                      </div>
                      <span className={`badge ${item.status}`}>{item.status}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </>
        )}

        {/* ---------- SCREEN 2: SEND FILES ---------- */}
        {screen === 'send' && (
          <>
            <div className="page-header">
              <div>
                <h1 className="page-title">Send Files</h1>
                <p className="page-subtitle">
                  Streaming 64 KiB binary chunks with backpressure — no file-size limits.
                </p>
              </div>
              <div className="row-actions">
                <button type="button" className="btn" onClick={() => setScreen('pair')}>
                  <QrCode size={16} /> {remotePeer ? remotePeer.deviceName : 'Select Device'}
                </button>
              </div>
            </div>

            <div className="content-card">
              <div
                className={`drop-zone ${isDragOver ? 'active' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragOver(true);
                }}
                onDragLeave={() => setIsDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragOver(false);
                  addFiles(e.dataTransfer.files);
                }}
              >
                <Upload size={28} color="var(--color-primary)" />
                <p style={{ margin: '10px 0 14px', fontWeight: 600 }}>
                  Drag and drop files here, or choose from disk
                </p>
                <div className="row-actions" style={{ justifyContent: 'center' }}>
                  <label className="btn btn-primary" style={{ cursor: 'pointer' }}>
                    <FileIcon size={16} /> Select Files
                    <input
                      type="file"
                      multiple
                      hidden
                      onChange={(e) => {
                        addFiles(e.target.files);
                        e.target.value = '';
                      }}
                    />
                  </label>
                  <label className="btn" style={{ cursor: 'pointer' }}>
                    <FolderOpen size={16} /> Select Folder
                    <input
                      type="file"
                      multiple
                      hidden
                      {...({ webkitdirectory: '' } as Record<string, string>)}
                      onChange={(e) => {
                        addFiles(e.target.files);
                        e.target.value = '';
                      }}
                    />
                  </label>
                </div>
              </div>

              {selectedFiles.length > 0 && (
                <div style={{ marginTop: 20 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                    <span style={{ fontSize: 14, fontWeight: 600 }}>
                      {selectedFiles.length} item(s) · Total {formatBytes(totalSelectedSize)}
                    </span>
                    <button type="button" className="btn btn-ghost" onClick={() => setSelectedFiles([])}>
                      Clear Selection
                    </button>
                  </div>
                  <div className="list-group">
                    {selectedFiles.map((item) => (
                      <div key={item.id} className="list-row">
                        <FileIcon size={18} color="var(--color-accent)" />
                        <div className="list-row-main">
                          <div className="list-row-title">{item.relativePath}</div>
                          <div className="list-row-meta">{formatBytes(item.file.size)}</div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          aria-label={`Remove ${item.file.name}`}
                          onClick={() => setSelectedFiles((prev) => prev.filter((f) => f.id !== item.id))}
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="row-actions" style={{ marginTop: 20, justifyContent: 'flex-end' }}>
                <button type="button" className="btn" onClick={() => setScreen('home')}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={selectedFiles.length === 0}
                  onClick={offerSelectedFiles}
                >
                  <Send size={16} /> Start Transfer
                </button>
              </div>
            </div>
          </>
        )}

        {/* ---------- SCREEN 3: RECEIVE FILES ---------- */}
        {screen === 'receive' && (
          <>
            <div className="page-header">
              <div>
                <h1 className="page-title">Receive Files</h1>
                <p className="page-subtitle">
                  {fsAccessSupported
                    ? 'Direct-to-disk streaming enabled (File System Access API).'
                    : 'Using browser Blob download fallback.'}
                </p>
              </div>
              <div className="row-actions">
                {!isReceiving ? (
                  <button type="button" className="btn btn-primary" onClick={startSignalingHost}>
                    Start Receiving
                  </button>
                ) : (
                  <button type="button" className="btn btn-danger" onClick={disconnectPeer}>
                    Stop Receiving
                  </button>
                )}
              </div>
            </div>

            <div className="two-col">
              <div className="content-card">
                <h2 style={{ margin: '0 0 12px', fontSize: 17 }}>Pairing QR & Code</h2>
                {sessionCode ? (
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
                    <QrCodeView value={sessionCode} />
                    <div style={{ fontSize: 24, fontWeight: 700, letterSpacing: '0.16em' }}>{sessionCode}</div>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void copyText(sessionCode, 'Session code')}
                    >
                      <Copy size={16} /> Copy Connection Information
                    </button>
                  </div>
                ) : (
                  <div className="empty-state">
                    <QrCode size={30} />
                    <h3>Not listening yet</h3>
                    <p>Start receiving via signaling or generate an offline QR/manual offer.</p>
                    <div className="row-actions" style={{ justifyContent: 'center' }}>
                      <button type="button" className="btn btn-primary" onClick={startSignalingHost}>
                        Generate QR Code
                      </button>
                      <button type="button" className="btn" onClick={() => setScreen('pair')}>
                        Offline Pairing
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="content-card">
                <h2 style={{ margin: '0 0 12px', fontSize: 17 }}>Incoming Requests</h2>
                {incomingOffer ? (
                  <div>
                    <div className="banner info">
                      <div>
                        <strong>{incomingOffer.senderName}</strong> ({incomingOffer.senderPlatform}) wants to send{' '}
                        <strong>{incomingOffer.files.length} file(s)</strong> ({formatBytes(incomingOffer.totalBytes)}).
                      </div>
                    </div>
                    <div className="list-group" style={{ marginBottom: 16 }}>
                      {incomingOffer.files.map((f) => (
                        <div key={f.fileId} className="list-row">
                          <FileIcon size={18} color="var(--color-accent)" />
                          <div className="list-row-main">
                            <div className="list-row-title">{f.relativePath}</div>
                            <div className="list-row-meta">{formatBytes(f.fileSize)}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="row-actions">
                      <button type="button" className="btn btn-primary" onClick={() => void acceptIncomingTransfer()}>
                        Accept
                      </button>
                      <button type="button" className="btn btn-danger" onClick={rejectIncomingTransfer}>
                        Reject
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="empty-state">
                    <ShieldCheck size={28} />
                    <h3>Waiting for sender</h3>
                    <p>Unknown devices can never send files without your explicit approval.</p>
                  </div>
                )}
              </div>
            </div>
          </>
        )}

        {/* ---------- SCREEN 4: QR PAIRING ---------- */}
        {screen === 'pair' && (
          <>
            <div className="page-header">
              <div>
                <h1 className="page-title">QR & Manual Pairing</h1>
                <p className="page-subtitle">
                  Connect via signaling code or offline DLP1 SDP exchange with zero relay servers.
                </p>
              </div>
              {connState === 'connected' && (
                <button type="button" className="btn btn-danger" onClick={disconnectPeer}>
                  Cancel Connection
                </button>
              )}
            </div>

            <div className="two-col">
              <div className="content-card">
                <h2 style={{ margin: '0 0 12px', fontSize: 17 }}>Generate 6-Digit PIN & QR</h2>
                {sessionCode ? (
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
                    <QrCodeView value={sessionCode} />
                    <div style={{ fontSize: 28, fontWeight: 700, letterSpacing: '0.18em', fontVariantNumeric: 'tabular-nums' }}>
                      {sessionCode}
                    </div>
                    <div className="row-actions" style={{ justifyContent: 'center' }}>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void copyText(sessionCode, '6-digit PIN')}
                      >
                        <Copy size={16} /> Copy PIN
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void startSignalingHost()}
                      >
                        Regenerate
                      </button>
                    </div>
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 12 }}>
                    <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>
                      Generate a 6-digit PIN and QR code so another device can scan or enter it to connect.
                    </p>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void startSignalingHost()}
                    >
                      <QrCode size={16} /> Generate PIN & QR
                    </button>
                  </div>
                )}
              </div>

              <div className="content-card">
                <h2 style={{ margin: '0 0 12px', fontSize: 17 }}>Join with Code or Scan QR</h2>
                <div className="field">
                  <label htmlFor="join-code">6-character session code</label>
                  <div className="row-actions">
                    <input
                      id="join-code"
                      className="input"
                      style={{ flex: 1 }}
                      placeholder="e.g. A7K9P2"
                      value={joinCodeInput}
                      onChange={(e) => setJoinCodeInput(e.target.value.toUpperCase())}
                    />
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void joinSignalingSession(joinCodeInput)}
                    >
                      Connect
                    </button>
                  </div>
                </div>
                <QrScannerView
                  onScan={(data) => void applyOfflinePacket(data)}
                  onError={(msg) => showMessage('error', msg)}
                />
              </div>

              <div className="content-card">
                <h2 style={{ margin: '0 0 12px', fontSize: 17 }}>Offline Manual SDP Fallback</h2>
                <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 0 }}>
                  Works with zero signaling server on any LAN or hotspot.
                </p>
                <div className="row-actions" style={{ marginBottom: 12 }}>
                  <button type="button" className="btn" onClick={() => void generateOfflineOffer()}>
                    Generate Offline Offer
                  </button>
                  {offlineOfferText && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void copyText(offlineOfferText, 'Offline offer')}
                    >
                      <Copy size={16} /> Copy Offer
                    </button>
                  )}
                </div>
                {offlineAnswerText && (
                  <div className="field">
                    <label htmlFor="offline-answer">Your Answer (copy back to sender)</label>
                    <textarea id="offline-answer" className="textarea" readOnly value={offlineAnswerText} />
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void copyText(offlineAnswerText, 'Offline answer')}
                    >
                      <Copy size={16} /> Copy Answer
                    </button>
                  </div>
                )}
                <div className="field">
                  <label htmlFor="offline-paste">Paste remote Offer / Answer (DLP1:...)</label>
                  <textarea
                    id="offline-paste"
                    className="textarea"
                    placeholder="DLP1:eyJ..."
                    value={offlinePasteInput}
                    onChange={(e) => setOfflinePasteInput(e.target.value)}
                  />
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!offlinePasteInput.trim()}
                  onClick={() => void applyOfflinePacket(offlinePasteInput)}
                >
                  Apply Pairing Packet
                </button>
              </div>
            </div>
          </>
        )}

        {/* ---------- SCREEN 5: ACTIVE TRANSFER ---------- */}
        {screen === 'active' && (
          <section className="content-card">
            {!activeTransfer ? (
              <div className="empty-state">
                <Send size={28} />
                <h3>No active transfer</h3>
                <p>Select files to send or open Receive Files to accept an incoming drop.</p>
                <button type="button" className="btn btn-primary" onClick={() => setScreen('send')}>
                  Send Files
                </button>
              </div>
            ) : (
              <>
                <div className="page-header" style={{ marginBottom: 12 }}>
                  <div>
                    <h1 className="page-title" style={{ fontSize: 22 }}>
                      {activeTransfer.direction === 'sent' ? 'Sending to' : 'Receiving from'}{' '}
                      {activeTransfer.peerName}
                    </h1>
                    <p className="page-subtitle">{activeTransfer.currentFileName}</p>
                  </div>
                  <span className={`badge ${activeTransfer.status}`}>{activeTransfer.status}</span>
                </div>

                {(() => {
                  const pct =
                    activeTransfer.totalBytes > 0
                      ? Math.min(100, Math.round((activeTransfer.transferredBytes / activeTransfer.totalBytes) * 100))
                      : 0;
                  const rem = Math.max(0, activeTransfer.totalBytes - activeTransfer.transferredBytes);
                  return (
                    <>
                      <div className="progress-track" aria-label={`Overall progress ${pct}%`}>
                        <div
                          className={`progress-fill ${activeTransfer.status === 'completed' ? 'success' : ''}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>

                      <div className="metrics-grid">
                        <div className="metric-box">
                          <div className="metric-label">Progress</div>
                          <div className="metric-value">{pct}%</div>
                        </div>
                        <div className="metric-box">
                          <div className="metric-label">Speed</div>
                          <div className="metric-value">{formatSpeed(activeTransfer.speedBytesPerSec)}</div>
                        </div>
                        <div className="metric-box">
                          <div className="metric-label">Transferred</div>
                          <div className="metric-value">
                            {formatBytes(activeTransfer.transferredBytes)} / {formatBytes(activeTransfer.totalBytes)}
                          </div>
                        </div>
                        <div className="metric-box">
                          <div className="metric-label">Remaining</div>
                          <div className="metric-value">{formatEta(rem, activeTransfer.speedBytesPerSec)}</div>
                        </div>
                      </div>
                    </>
                  );
                })()}

                <div className="row-actions" style={{ marginBottom: 20 }}>
                  {activeTransfer.status === 'active' && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        pausedRef.current = true;
                        peerRef.current?.sendControl('TRANSFER_PAUSE', { transferId: activeTransfer.transferId });
                        setActiveTransfer((p) => (p ? { ...p, status: 'paused' } : null));
                      }}
                    >
                      <Pause size={16} /> Pause
                    </button>
                  )}
                  {activeTransfer.status === 'paused' && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => {
                        pausedRef.current = false;
                        peerRef.current?.sendControl('TRANSFER_RESUME', { transferId: activeTransfer.transferId });
                        setActiveTransfer((p) => (p ? { ...p, status: 'active' } : null));
                      }}
                    >
                      <Play size={16} /> Resume
                    </button>
                  )}
                  {(activeTransfer.status === 'active' || activeTransfer.status === 'paused') && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => {
                        cancelledRef.current = true;
                        for (const buf of receiveMapRef.current.values()) {
                          void buf.writable?.abort().catch(() => {});
                        }
                        receiveMapRef.current.clear();
                        revokeObjectUrls();
                        peerRef.current?.sendControl('TRANSFER_CANCEL', { transferId: activeTransfer.transferId });
                        setActiveTransfer((p) => (p ? { ...p, status: 'cancelled' } : null));
                      }}
                    >
                      <X size={16} /> Cancel
                    </button>
                  )}
                </div>

                <div className="list-group">
                  {activeTransfer.files.map((f) => (
                    <div key={f.fileId} className="list-row">
                      <FileIcon size={18} color="var(--color-accent)" />
                      <div className="list-row-main">
                        <div className="list-row-title">{f.fileName}</div>
                        <div className="list-row-meta">
                          {formatBytes(f.transferredBytes)} / {formatBytes(f.fileSize)}
                        </div>
                      </div>
                      {f.verified && <CheckCircle2 size={18} color="var(--color-success)" />}
                    </div>
                  ))}
                </div>
              </>
            )}
          </section>
        )}

        {/* ---------- SCREEN 6: TRANSFER COMPLETION ---------- */}
        {screen === 'complete' && activeTransfer && (
          <section className="content-card">
            <div style={{ textAlign: 'center', marginBottom: 20 }}>
              <CheckCircle2
                size={44}
                color={activeTransfer.status === 'completed' ? 'var(--color-success)' : 'var(--color-danger)'}
              />
              <h1 className="page-title" style={{ marginTop: 10 }}>
                {activeTransfer.status === 'completed' ? 'Transfer Verified & Complete' : 'Transfer Finished with Issues'}
              </h1>
              <p className="page-subtitle">
                {formatBytes(activeTransfer.totalBytes)} in {(activeTransfer.durationMs / 1000).toFixed(1)}s · SHA-256 checked
              </p>
            </div>

            <div className="list-group" style={{ marginBottom: 20 }}>
              {activeTransfer.files.map((f) => (
                <div key={f.fileId} className="list-row">
                  <FileIcon size={18} color="var(--color-accent)" />
                  <div className="list-row-main">
                    <div className="list-row-title">{f.fileName}</div>
                    <div className="list-row-meta">
                      {formatBytes(f.fileSize)} · {f.verified ? 'SHA-256 Verified' : 'Verification pending/failed'}
                    </div>
                  </div>
                  {f.downloadUrl && (
                    <a className="btn" href={f.downloadUrl} download={f.fileName}>
                      <Download size={16} /> Download
                    </a>
                  )}
                </div>
              ))}
            </div>

            <div className="row-actions" style={{ justifyContent: 'center' }}>
              <button type="button" className="btn btn-primary" onClick={() => setScreen('home')}>
                Back to Home
              </button>
              <button type="button" className="btn" onClick={() => setScreen('history')}>
                View History
              </button>
            </div>
          </section>
        )}

        {/* ---------- SCREEN 7: HISTORY ---------- */}
        {screen === 'history' && (
          <>
            <div className="page-header">
              <div>
                <h1 className="page-title">Transfer History</h1>
                <p className="page-subtitle">Stored locally in IndexedDB — never uploaded.</p>
              </div>
              {history.length > 0 && (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={async () => {
                    await clearAllHistory();
                    setHistory([]);
                    showMessage('info', 'Transfer history cleared.');
                  }}
                >
                  Clear History
                </button>
              )}
            </div>

            <div className="content-card">
              <div className="row-actions" style={{ marginBottom: 16 }}>
                <div className="segmented" role="tablist" aria-label="Filter transfers">
                  {(['all', 'sent', 'received'] as const).map((tab) => (
                    <button
                      key={tab}
                      type="button"
                      role="tab"
                      aria-selected={historyFilter === tab}
                      className={historyFilter === tab ? 'active' : ''}
                      onClick={() => setHistoryFilter(tab)}
                    >
                      {tab[0].toUpperCase() + tab.slice(1)}
                    </button>
                  ))}
                </div>
                <div style={{ position: 'relative', flex: 1, minWidth: 180 }}>
                  <Search
                    size={16}
                    aria-hidden="true"
                    style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-tertiary)' }}
                  />
                  <input
                    className="input"
                    style={{ paddingLeft: 36 }}
                    aria-label="Search filename or device"
                    placeholder="Search filename or device"
                    value={historySearch}
                    onChange={(e) => setHistorySearch(e.target.value)}
                  />
                </div>
                <input
                  type="date"
                  className="input"
                  style={{ width: 'auto' }}
                  aria-label="Filter by date"
                  value={historyDate}
                  onChange={(e) => setHistoryDate(e.target.value)}
                />
              </div>

              {filteredHistory.length === 0 ? (
                <div className="empty-state">
                  <Clock size={28} />
                  <h3>No matching transfers</h3>
                  <p>Completed, cancelled, and failed transfers will appear here.</p>
                </div>
              ) : (
                <div className="list-group">
                  {filteredHistory.map((item) => (
                    <div key={item.transferId} className="list-row">
                      <div className="list-row-main">
                        <div className="list-row-title">
                          {item.files[0]?.fileName ?? 'Transfer'}
                          {item.files.length > 1 ? ` +${item.files.length - 1}` : ''}
                        </div>
                        <div className="list-row-meta">
                          {item.direction === 'sent' ? 'Sent to' : 'Received from'} {item.peerName} ·{' '}
                          {formatBytes(item.totalBytes)} · {new Date(item.createdAt).toLocaleString()}
                        </div>
                      </div>
                      <span className={`badge ${item.status}`}>{item.status}</span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon"
                        aria-label="Delete entry"
                        onClick={async () => {
                          await deleteHistoryEntry(item.transferId);
                          setHistory((prev) => prev.filter((x) => x.transferId !== item.transferId));
                        }}
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        {/* ---------- SCREEN 8: SETTINGS ---------- */}
        {screen === 'settings' && (
          <>
            <div className="page-header">
              <div>
                <h1 className="page-title">Settings</h1>
                <p className="page-subtitle">Browser identity, signaling server, and download preferences.</p>
              </div>
            </div>

            <div className="content-card">
              <div className="field">
                <label htmlFor="device-name">Device Name</label>
                <input
                  id="device-name"
                  className="input"
                  value={settings.deviceName}
                  onChange={(e) => {
                    const next = { ...settings, deviceName: e.target.value };
                    setSettings(next);
                    saveSettings(next);
                  }}
                />
              </div>

              <div className="field">
                <label htmlFor="signaling-url">Signaling Server URL (metadata only)</label>
                <input
                  id="signaling-url"
                  className="input"
                  value={settings.signalingUrl}
                  onChange={(e) => {
                    const next = { ...settings, signalingUrl: e.target.value };
                    setSettings(next);
                    saveSettings(next);
                  }}
                />
              </div>

              <div className="list-group">
                <div className="list-row">
                  <div className="list-row-main">
                    <div className="list-row-title">Direct-to-Disk Streaming (File System Access API)</div>
                    <div className="list-row-meta">
                      {fsAccessSupported
                        ? 'Supported in this browser — saves large files with flat RAM usage.'
                        : 'Not supported in this browser — using Blob download fallback.'}
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.useFileSystemAccess && fsAccessSupported}
                    disabled={!fsAccessSupported}
                    aria-label="Enable direct-to-disk streaming"
                    onChange={(e) => {
                      const next = { ...settings, useFileSystemAccess: e.target.checked };
                      setSettings(next);
                      saveSettings(next);
                    }}
                  />
                </div>
                <div className="list-row">
                  <div className="list-row-main">
                    <div className="list-row-title">Device ID</div>
                    <div className="list-row-meta" style={{ fontFamily: 'monospace' }}>{settings.deviceId}</div>
                  </div>
                </div>
                <div className="list-row">
                  <div className="list-row-main">
                    <div className="list-row-title">Protocol & Privacy</div>
                    <div className="list-row-meta">
                      DLP v{DLP_VERSION} · WebRTC DTLS-encrypted P2P · Zero cloud file storage · No TURN relay by default.
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </>
        )}
      </main>

      {/* Floating Liquid Glass Tab Bar */}
      <nav className="tab-bar-wrap" aria-label="Primary navigation">
        <div className="tab-bar glass">
          {(
            [
              { id: 'home', label: 'Home', Icon: Home },
              { id: 'send', label: 'Send', Icon: Send },
              { id: 'receive', label: 'Receive', Icon: Download },
              { id: 'pair', label: 'Pair', Icon: QrCode },
              { id: 'settings', label: 'Settings', Icon: Settings },
            ] as const
          ).map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              className={`tab-item ${screen === id ? 'active' : ''}`}
              aria-current={screen === id ? 'page' : undefined}
              onClick={() => setScreen(id)}
            >
              <Icon size={19} />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </nav>
    </div>
  );
}
