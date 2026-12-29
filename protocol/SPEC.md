# DropLink Protocol Specification (DLP v1.0)

DropLink Protocol (DLP) is the shared, versioned wire protocol used by both the native Android app and the browser-based Web app to establish direct peer-to-peer WebRTC DataChannel sessions and transfer files with streaming integrity verification and zero cloud file storage.

## 1. Design Principles

- **Direct P2P data plane**: All file bytes flow strictly over WebRTC DataChannels (`ordered: true` for control, `ordered: true` binary channel for chunks).
- **Zero-cloud signaling**: Signaling exchanges only SDP offers/answers, ICE candidates, and session pairing metadata. Offline QR/manual copy-paste signaling is a first-class fallback.
- **No TURN relay by default**: File contents never traverse relay servers.
- **Bounded memory & streaming**: Files are never loaded wholly into RAM. Chunks are bounded to 64 KB SCTP frames (safe across Chrome, Edge, and native Android libwebrtc).
- **Streaming SHA-256 verification**: Senders hash incrementally while reading; receivers hash incrementally while writing. Completion is declared only after digest match and finalization.
- **Safe validation**: Strict protocol version negotiation, schema checks, filename sanitization, and path traversal rejection on every message.

## 2. Message Envelope (JSON Control Channel)

Every DLP control message conforms to the following envelope:

```json
{
  "version": "1.0",
  "type": "TRANSFER_OFFER",
  "sessionId": "uuid-v4",
  "senderId": "device-uuid",
  "receiverId": "device-uuid",
  "timestamp": 1735468800000,
  "payload": {}
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `version` | string | Yes | Semantic protocol version (`"1.0"`). |
| `type` | string | Yes | One of the 19 required message types below. |
| `sessionId` | string | Yes | Ephemeral pairing session identifier. |
| `senderId` | string | Yes | Ephemeral/local device identifier. |
| `receiverId` | string | Optional | Target peer device identifier when known. |
| `timestamp` | number | Yes | Unix epoch milliseconds. |
| `payload` | object | Yes | Type-specific structured object. |

## 3. Required Message Types

1. `DISCOVER` — Broadcast/announce device presence for discovery.
2. `DEVICE_INFO` — Device identity (`deviceId`, `deviceName`, `platform`, `protocolVersion`, `capabilities`).
3. `PAIR_REQUEST` — Pairing handshake with ephemeral token and peer info.
4. `PAIR_APPROVED` — Receiver approved pairing.
5. `PAIR_REJECTED` — Receiver rejected pairing (with optional `reason`).
6. `TRANSFER_OFFER` — Propose a batch of files (`transferId`, `files[]`, `totalBytes`).
7. `TRANSFER_ACCEPT` — Receiver approved incoming transfer (optionally with `resumeOffsets`).
8. `TRANSFER_REJECT` — Receiver declined incoming transfer.
9. `TRANSFER_START` — Sender begins streaming transfer (`transferId`).
10. `FILE_METADATA` — File header before chunks (`fileId`, `fileName`, `relativePath`, `mimeType`, `fileSize`, `chunkSize`, `totalChunks`, `resumeOffset`).
11. `FILE_CHUNK` — Control descriptor or binary frame marker (`fileId`, `chunkIndex`, `offset`, `size`).
12. `TRANSFER_PROGRESS` — Periodic progress snapshot (`transferId`, `fileId`, `transferredBytes`, `totalBytes`, `speedBytesPerSec`).
13. `TRANSFER_PAUSE` — Pause active transfer (`transferId`, `lastVerifiedOffset`).
14. `TRANSFER_RESUME` — Resume transfer from verified offset (`transferId`, `fileId`, `offset`).
15. `TRANSFER_CANCEL` — Cancel entire transfer or single file (`transferId`, optional `fileId`, `reason`).
16. `TRANSFER_VERIFY` — Sender announces expected digest (`transferId`, `fileId`, `sha256`). Receiver replies with `{ verified: boolean, actualSha256 }`.
17. `TRANSFER_COMPLETE` — All files finalized and verified (`transferId`, `durationMs`, `totalBytes`).
18. `TRANSFER_ERROR` — Structured error (`code`, `message`, `recoverable`, optional `fileId`).
19. `SESSION_CLOSE` — Graceful session teardown (`reason`).

## 4. Binary Chunk Frame Format (High-Throughput Data Channel)

To avoid base64 inflation (+33% overhead) and JSON parsing overhead on hot transfer paths, file bytes are transmitted over the binary WebRTC DataChannel using a compact 24-byte header followed immediately by raw bytes:

```
Bytes  0.. 3: Magic bytes "DLP1" (0x44, 0x4C, 0x50, 0x31)
Bytes  4.. 7: uint32 big-endian fileIndex (index inside current TRANSFER_OFFER)
Bytes  8..15: uint64 big-endian byteOffset (exact byte offset in file)
Bytes 16..19: uint32 big-endian payloadLength (<= 65536 bytes)
Bytes 20..23: uint32 big-endian flags (0x01 = LAST_CHUNK_OF_FILE)
Bytes 24.. N: Raw file payload bytes
```

### Backpressure Tuning (High Speed, Low RAM)
- `CHUNK_SIZE = 65536` bytes (64 KiB) — optimal SCTP frame size across Chrome, Edge, and Android WebRTC.
- `BUFFERED_AMOUNT_HIGH = 2 * 1024 * 1024` (2 MiB) — pause reader loop when exceeded.
- `BUFFERED_AMOUNT_LOW = 512 * 1024` (512 KiB) — resume reader immediately on `bufferedamountlow` event.
- Single reusable `ArrayBuffer` / `ByteArray` per transfer loop minimizes GC pressure and keeps resident memory flat even for multi-gigabyte files.

## 5. Protocol Version Negotiation

Both peers send `DEVICE_INFO` containing `protocolVersion`. Major version mismatch (`major(local) != major(remote)`) safely aborts the session with `TRANSFER_ERROR` (`code: "INCOMPATIBLE_PROTOCOL"`). Minor version differences degrade gracefully by ignoring unknown optional payload fields.

## 6. Security & Filename Sanitization

- Reject any filename/path containing `..`, leading `/`, `\`, null bytes `\0`, or Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`).
- Strip control characters (`0x00–0x1F`).
- Duplicate filenames are automatically renamed (`file (1).ext`, `file (2).ext`) without overwriting existing files.
- Pairing tokens are ephemeral CSPRNG values expiring after 5 minutes (configurable).
- Unknown devices never auto-accept; explicit receiver approval is required.
