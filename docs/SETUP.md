# DropLink Setup, Network Configuration & Architecture

## Architecture Overview

DropLink strictly separates:
1. **Control / Signaling Plane**: Ephemeral WebSocket signaling server (`signaling/`) exchanges only SDP offers/answers, ICE candidates, and pairing approvals. No file bytes ever touch it.
2. **Offline Fallback**: Manual / QR SDP copy-paste allows pairing with zero signaling server.
3. **Data Plane**: Direct WebRTC DataChannels (DTLS-encrypted, SCTP reliable ordered) with binary `DLP1` framing and zero TURN relay by default.

## Network Requirements & Troubleshooting

| Scenario | Support | Notes |
|----------|---------|-------|
| Same Wi-Fi network | Full | Best speed (10–80+ MB/s on Wi-Fi 5/6) |
| Android mobile hotspot | Full | Direct local subnet, zero internet required |
| Windows Mobile Hotspot | Full | Enable private network firewall rule for browser |
| Guest / AP-isolated Wi-Fi | Blocked by router | Switch to mobile hotspot; DropLink reports ICE failure clearly |
| Corporate VPN / strict firewall | May block UDP | Temporarily split-tunnel or use hotspot |

### Signaling Server Configuration
- Default port: `8080` (configurable via `PORT` env var)
- Session TTL: 5 minutes (configurable via `SESSION_TTL_MS` env var)
- Health check endpoint: `GET /health`
- Production deployment: Terminate TLS (`wss://`) via Caddy, Nginx, or Cloudflare Tunnel.

## Known Limitations (Honest Disclosure)

1. **Browser mDNS Discovery**: Browsers cannot freely query local LAN mDNS services due to sandbox security. Android uses native `NsdManager`; browsers discover via QR code, manual SDP, or shared signaling room.
2. **Background Browser Transfers**: Desktop browsers may throttle or terminate transfers if the tab is closed. Android uses a native Foreground Service (`dataSync`) so transfers survive minimization and screen-off.
3. **File System Access API**: Direct-to-disk streaming requires Chrome 86+ or Edge 86+ on desktop. Other browsers fall back to Blob download (higher RAM usage for multi-GB files).
4. **No TURN Relay by Default**: By design, file contents never pass through third-party relay servers. Two devices behind symmetric NATs on different networks cannot transfer directly.

## Android Release Build Instructions

1. Generate a keystore:
   ```bash
   keytool -genkey -v -keystore droplink-release.jks -alias droplink -keyalg RSA -keysize 2048 -validity 10000
   ```
2. Configure signing properties in `android/gradle.properties` (never commit secrets).
3. Run:
   ```bash
   cd android
   gradle assembleRelease
   ```
4. Output APK: `android/app/build/outputs/apk/release/app-release.apk` (minified with R8).

## Future Development Roadmap

- Wi-Fi Direct native Android-to-Android transport for maximum throughput.
- Parallel striped DataChannels for saturating Wi-Fi 6E links.
- Delta/chunked resume manifest exchange across reconnects.
- Desktop Tauri/Electron companion shell for always-on background mDNS receiving on Windows.
