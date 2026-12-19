/**
 * Removes WebRTC from a sandboxed frame (dashboards, MCP Apps) before any
 * authored script runs. Measured 2026-12-19 in real Electron: CSP `webrtc
 * 'block'` is not enforced, and an `RTCPeerConnection` sent STUN packets and TURN
 * credentials carrying page data to a host and port of the page's choosing, over
 * UDP and TCP, outside the frame's CSP. Non-configurable, so `delete` and
 * reassignment cannot restore it. This holds because the frame has no
 * `unsafe-eval`, `frame-src 'none'` and `worker-src 'none'`, so no fresh realm is
 * reachable to recover the constructor from.
 */
export const NO_WEBRTC_JS = `for (var n of ['RTCPeerConnection', 'webkitRTCPeerConnection']) Object.defineProperty(window, n, { value: undefined, writable: false, configurable: false });`;

export const NO_WEBRTC_SCRIPT = `<script>${NO_WEBRTC_JS}</script>`;
