# DropLink (OFFLINK)

Cross-platform, direct peer-to-peer local file-sharing ecosystem for **Android** (native Kotlin + Jetpack Compose) and **Windows** (Chrome / Edge React + TypeScript PWA) with **zero cloud file storage**, **streaming low-RAM transfers**, and **SHA-256 verification**.

## Repository Structure

```
OFFLINK/
├── protocol/          # Shared DropLink Protocol (DLP v1.0) spec & schema
├── signaling/         # Independent, lightweight WebSocket signaling server (Node.js)
├── web/               # React + TypeScript + Vite PWA with Liquid Glass UI
├── android/           # Native Kotlin + Jetpack Compose Android app (MVVM + Clean Arch)
└── docs/              # Setup, network configuration, limitations & roadmap
```

## Key Performance & Efficiency Characteristics

- **Binary WebRTC Framing (`DLP1`)**: Compact 24-byte header + raw bytes over DataChannels (no Base64 +33% overhead).
- **Flat, Low RAM Usage**: Fixed 64 KiB chunk streaming with `bufferedAmount` backpressure (`512 KiB` low / `2 MiB` high water marks). Files of any size (100 MB, 500 MB, 2+ GB) never load fully into memory.
- **Direct-to-Disk Writing (Web)**: Uses File System Access API (`FileSystemWritableFileStream`) in Chrome/Edge with automatic Blob fallback for unsupported browsers.
- **Streaming SHA-256 Integrity**: Incremental hashing on both Android (`MessageDigest`) and Web (pure-JS/Web Worker streaming SHA-256) verified before declaring completion.
- **Pause, Resume & Cancel**: Verified byte-offset tracking persisted locally (`IndexedDB` on Web, `Room` on Android).
- **Offline QR / Manual Signaling Fallback**: Works even without a signaling server by exchanging compressed SDP tokens directly via QR or copy-paste.

## Quick Start

### 1. Signaling Server (Optional — only for SDP/ICE handshake)
```bash
cd signaling
npm install
npm test
npm start   # Listens on ws://localhost:8080 (TLS via reverse proxy in production)
```

### 2. Web Application (Windows Chrome / Edge)
```bash
cd web
npm install
npm test
npm run dev     # Development server
npm run build   # Production bundle -> web/dist
```

### 3. Android Application
```bash
cd android
gradle testDebugUnitTest
gradle assembleDebug   # Debug APK -> android/app/build/outputs/apk/debug/app-debug.apk
```

See [docs/SETUP.md](docs/SETUP.md) for detailed instructions, network troubleshooting, known limitations, and roadmap.
