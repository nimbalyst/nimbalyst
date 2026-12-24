/**
 * The relay: a person's devices and a machine they control reach each other
 * through a room that forwards opaque frames. The room can neither read nor
 * alter what it carries; everything between two devices is encrypted end to
 * end inside the frames.
 *
 * This file is the single source of every type and value that crosses the
 * wire, the ones only a later slice uses included, so no other package
 * declares a relay constant of its own. The contract is
 * `nimbalyst-local/plans/relay-wire-spec.md`; section numbers in the comments
 * below are that file's.
 *
 * Rules for JSON here: members not named are ignored by a receiver. Binary
 * values are base64url without padding, except `endpoint`, `pipe` and `keyId`,
 * which are lowercase hex. `connectedAt`, `enrolledAt` and `addedAt` are
 * milliseconds since the epoch, `iat` and `exp` are seconds, and a member
 * ending in `Ms` is a length of time.
 */

// ---------------------------------------------------------------------------
// The room and the connect (sections 1 and 2)
// ---------------------------------------------------------------------------

export const RELAY_PROTOCOL_VERSION = 1;

/** Room id on the wire: org:{orgId}:user:{userId}:relay (one room per person). */
export type RelayRoomId = `org:${string}:user:${string}:relay`;

export function relayRoomId(orgId: string, userId: string): RelayRoomId {
  return `org:${orgId}:user:${userId}:relay`;
}

/** The `roomPath` of every reply and code: the path the socket is opened at. */
export function relayRoomPath(orgId: string, userId: string): `/sync/${RelayRoomId}` {
  return `/sync/${relayRoomId(orgId, userId)}`;
}

export const RELAY_MAX_SOCKETS = 64;

/** Query parameters of a connect. */
export interface RelayConnectParams {
  /** Always `1`. */
  v: string;
  /** 16 random bytes in hex, made fresh for this socket. */
  endpoint: string;
  /** Ignored with a host token, whose `hostId` is used. */
  device: string;
  /** Forced to `host` with a host token. */
  kind: RelayDeviceKind;
  name: string;
  /** base64url X25519 public key. Ignored with a host token, whose own is used. */
  noiseKey?: string;
  /** Endpoint id of the caller's own stale socket. Allowed only with a host token. */
  supersedes?: string;
  /** Only for a client whose socket cannot set the Authorization header. */
  token?: string;
}

export const RELAY_DEVICE_KINDS = ['desktop', 'host', 'mobile'] as const;
export type RelayDeviceKind = (typeof RELAY_DEVICE_KINDS)[number];

/** An endpoint id, a pipe id or a key id: 16 bytes in lowercase hex. */
export const RELAY_ID_PATTERN = /^[0-9a-f]{32}$/;
/** A device id or a host id. */
export const RELAY_DEVICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
export const RELAY_ID_BYTES = 16;
/** A public key, X25519 or Ed25519, is always its raw bytes: 43 base64url characters. */
export const RELAY_PUBLIC_KEY_BYTES = 32;
export const RELAY_SIGNATURE_BYTES = 64;

/** The `name` parameter as sent, in UTF-8. */
export const RELAY_NAME_MAX_BYTES = 256;
/** A name after `cleanDeviceName`. */
export const RELAY_NAME_MAX_CODE_POINTS = 64;

/** Close codes the room uses. */
export const RELAY_CLOSE_SUPERSEDED = 4001;
export const RELAY_CLOSE_HOST_REMOVED = 4003;
export const RELAY_CLOSE_TOKEN_EXPIRED = 4004;

/** Text keepalive, only for a client whose socket cannot send a protocol ping. */
export const RELAY_KEEPALIVE_PING = 'ping';
export const RELAY_KEEPALIVE_PONG = 'pong';
export const RELAY_KEEPALIVE_INTERVAL_MS = 30_000;

const NAME_REMOVED = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/gu;

/**
 * The one way a device's or a host's name is cleaned, by the room and by every
 * device that receives one. Names are shown to a person who is deciding whether
 * to trust a machine, so nothing invisible or direction-changing survives. The
 * result may be empty, and nothing may compare or hash it.
 */
export function cleanDeviceName(name: string): string {
  const cleaned = name.replace(NAME_REMOVED, '').replace(/\s+/gu, ' ').trim();
  return Array.from(cleaned).slice(0, RELAY_NAME_MAX_CODE_POINTS).join('').trim();
}

// ---------------------------------------------------------------------------
// What the room sends (section 3)
// ---------------------------------------------------------------------------

export type RelayPeerAuth = 'user' | 'host';

export interface RelayPeer {
  endpoint: string;
  device: string;
  kind: RelayDeviceKind;
  name: string;
  auth: RelayPeerAuth;
  /** Present for a host. */
  keyId?: string;
  /** A host's comes from its token; a user's device states its own, unproven. */
  noiseKey?: string;
  connectedAt: number;
}

export interface RelayRoomLimits {
  maxFrameBytes: number;
  messagesPerMinute: number;
  bytesPerMinute: number;
}

export interface RelayReadyMessage {
  type: 'relayReady';
  v: 1;
  endpoint: string;
  /** Every other socket, in any order. */
  peers: RelayPeer[];
  limits: RelayRoomLimits;
}

export interface RelayPeerJoinedMessage {
  type: 'relayPeerJoined';
  peer: RelayPeer;
}

export interface RelayPeerLeftMessage {
  type: 'relayPeerLeft';
  endpoint: string;
}

export type RelayErrorCode = 'targetUnavailable' | 'tooLarge' | 'rateLimited' | 'badFrame';

export interface RelayErrorMessage {
  type: 'relayError';
  code: RelayErrorCode;
  /** Both copied from the refused frame, when it was long enough to hold them. */
  endpoint?: string;
  pipe?: string;
}

export type RelayRoomMessage =
  | RelayReadyMessage
  | RelayPeerJoinedMessage
  | RelayPeerLeftMessage
  | RelayErrorMessage;

// ---------------------------------------------------------------------------
// The envelope (section 4)
// ---------------------------------------------------------------------------

export const RELAY_ENVELOPE_VERSION = 0x01;

export const RELAY_FRAME_MESSAGE_1 = 0x01;
export const RELAY_FRAME_MESSAGE_2 = 0x02;
export const RELAY_FRAME_RECORD = 0x03;
export const RELAY_FRAME_RESET = 0x04;
export type RelayFrameKind =
  | typeof RELAY_FRAME_MESSAGE_1
  | typeof RELAY_FRAME_MESSAGE_2
  | typeof RELAY_FRAME_RECORD
  | typeof RELAY_FRAME_RESET;

export const RELAY_OFFSET_VERSION = 0;
export const RELAY_OFFSET_KIND = 1;
/** Two bytes, written as zero. */
export const RELAY_OFFSET_RESERVED = 2;
/** 16 bytes: the destination as sent, the source as delivered. */
export const RELAY_OFFSET_ENDPOINT = 4;
export const RELAY_OFFSET_PIPE = 20;
export const RELAY_HEADER_BYTES = 36;
export const RELAY_MAX_PAYLOAD_BYTES = 65_535;
/** Header and one byte of payload. */
export const RELAY_MIN_FRAME_BYTES = RELAY_HEADER_BYTES + 1;
export const RELAY_MAX_FRAME_BYTES = RELAY_HEADER_BYTES + RELAY_MAX_PAYLOAD_BYTES;

/** The room's budget for one socket, and the pace a device keeps so it is never refused. */
export const RELAY_BUDGET_WINDOW_MS = 60_000;
export const RELAY_BUDGET_MESSAGES = 6_000;
export const RELAY_BUDGET_BYTES = 400 * 1024 * 1024;
export const RELAY_PACE_FRAMES = 5_400;
export const RELAY_PACE_BYTES = 360 * 1024 * 1024;

export const RELAY_LIMITS: Readonly<RelayRoomLimits> = {
  maxFrameBytes: RELAY_MAX_FRAME_BYTES,
  messagesPerMinute: RELAY_BUDGET_MESSAGES,
  bytesPerMinute: RELAY_BUDGET_BYTES,
};

// ---------------------------------------------------------------------------
// Keys and the handshake (section 5)
// ---------------------------------------------------------------------------

/** `keyId` is the first 16 bytes of SHA-256(label || 0x00 || public key), `fingerprint` the first 10. */
export const RELAY_KEY_LABEL = 'nimbalyst-relay-key-v1';
export const RELAY_KEY_ID_BYTES = 16;
export const RELAY_FINGERPRINT_BYTES = 10;
/** Bits most significant first, five at a time, no padding and no check symbol. */
export const RELAY_BASE32_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export const RELAY_NOISE_PROTOCOL_NAME = 'Noise_IK_25519_AESGCM_SHA256';
export const RELAY_PROLOGUE_LABEL = 'nimbalyst-relay-pipe-v1';

export const RELAY_MAX_HANDSHAKE_PAYLOAD_BYTES = 1_024;
export const RELAY_MESSAGE_1_MIN_BYTES = 96;
export const RELAY_MESSAGE_1_MAX_BYTES = 1_120;
export const RELAY_MESSAGE_2_MIN_BYTES = 48;
export const RELAY_MESSAGE_2_MAX_BYTES = 1_072;

/** Payload of message 1. At most one of `admit` and `join`. */
export interface RelayHelloPayload {
  v: 1;
  name: string;
  kind: 'desktop' | 'mobile';
  admit?: { token: string };
  join?: { commit: string };
}

export type RelayHelloResult = 'ok' | 'pending' | 'refused';

export type RelayRefusalReason =
  | 'notAllowed'
  | 'busy'
  | 'inviteInvalid'
  | 'denied'
  | 'unsupported'
  | 'shuttingDown';

/** Payload of message 2. */
export type RelayHelloReply =
  | { v: 1; result: 'ok'; hostName: string }
  | { v: 1; result: 'refused'; hostName: string; reason: RelayRefusalReason }
  | {
      v: 1;
      result: 'pending';
      hostName: string;
      requestId: string;
      expiresInMs: number;
      /** For a `join` only. */
      nonce?: string;
    };

/** Wait for message 2 at the client, and life of a half-open entry at the host. */
export const RELAY_HANDSHAKE_WAIT_MS = 5_000;
/** How long `onOpen` may take before the pipe is closed as busy. */
export const RELAY_ON_OPEN_TIMEOUT_MS = 10_000;

export const RELAY_MESSAGE_1_WINDOW_MS = 1_000;
export const RELAY_MESSAGE_1_PER_ENDPOINT = 10;
export const RELAY_MESSAGE_1_TOTAL = 20;

export const RELAY_HALF_OPEN_ADMITTED = 16;
export const RELAY_HALF_OPEN_OTHER = 8;
export const RELAY_HALF_OPEN_PER_ENDPOINT = 2;
export const RELAY_MAX_ATTACHED = 16;
export const RELAY_MAX_ATTACHED_PER_KEY = 4;
export const RELAY_MAX_WAITING = 4;
/** At this many (source endpoint, pipe id) pairs a host replaces its socket. */
export const RELAY_MAX_SEEN_PAIRS = 4_096;

/** The third failure inside the window makes the host ignore the endpoint for `IGNORE_MS`. */
export const RELAY_FAILURES_BEFORE_IGNORE = 3;
export const RELAY_FAILURE_WINDOW_MS = 60_000;
export const RELAY_IGNORE_MS = 60_000;
export const RELAY_FAILURE_TABLE_ENDPOINTS = 256;

// ---------------------------------------------------------------------------
// Records (section 6)
// ---------------------------------------------------------------------------

export const RELAY_RECORD_DATA = 0x00;
export const RELAY_RECORD_ACK = 0x01;
export const RELAY_RECORD_OPEN = 0x02;
export const RELAY_RECORD_PING = 0x03;
export const RELAY_RECORD_PONG = 0x04;
export const RELAY_RECORD_CLOSE = 0x05;
export const RELAY_RECORD_RESULT = 0x06;
export type RelayRecordType =
  | typeof RELAY_RECORD_DATA
  | typeof RELAY_RECORD_ACK
  | typeof RELAY_RECORD_OPEN
  | typeof RELAY_RECORD_PING
  | typeof RELAY_RECORD_PONG
  | typeof RELAY_RECORD_CLOSE
  | typeof RELAY_RECORD_RESULT;

export const RELAY_AEAD_TAG_BYTES = 16;
/** Type byte and `received`. */
export const RELAY_RECORD_HEADER_BYTES = 9;
export const RELAY_MAX_RECORD_CIPHERTEXT_BYTES = 65_535;
export const RELAY_MAX_RECORD_PLAINTEXT_BYTES = 65_519;
export const RELAY_MAX_RECORD_DATA_BYTES = 65_510;
/** Body of `open` when message 1 carried `join`; empty otherwise. */
export const RELAY_OPEN_JOIN_BODY_BYTES = 16;

export const RELAY_RESULT_APPROVED = 1;
export const RELAY_RESULT_DENIED = 2;
export const RELAY_RESULT_EXPIRED = 3;
export type RelayResultStatus =
  | typeof RELAY_RESULT_APPROVED
  | typeof RELAY_RESULT_DENIED
  | typeof RELAY_RESULT_EXPIRED;

/** Reasons in a `close` record. A receiver accepts any value. */
export const RELAY_CLOSE_REASON_NORMAL = 1;
export const RELAY_CLOSE_REASON_REKEY = 2;
export const RELAY_CLOSE_REASON_PROTOCOL_ERROR = 3;
export const RELAY_CLOSE_REASON_SLOW_CONSUMER = 4;
export const RELAY_CLOSE_REASON_REMOVED = 5;
export const RELAY_CLOSE_REASON_INVITE_INVALID = 6;
export const RELAY_CLOSE_REASON_BUSY = 7;
export const RELAY_CLOSE_REASON_SHUTTING_DOWN = 8;
export const RELAY_CLOSE_REASON_TIMED_OUT = 9;

/** The one byte of a reset frame. */
export const RELAY_RESET_BAD_VERSION = 1;
export const RELAY_RESET_HANDSHAKE_FAILED = 2;
export const RELAY_RESET_BUSY = 3;
export const RELAY_RESET_UNKNOWN_PIPE = 4;
export const RELAY_RESET_CLOSING = 5;
/** Reset 4 goes out at most once per unknown pair in this time. */
export const RELAY_RESET_UNKNOWN_INTERVAL_MS = 10_000;

/** Data bytes sent and not yet covered. */
export const RELAY_WINDOW_BYTES = 2 * 1024 * 1024;

/** Timer A. */
export const RELAY_ACK_DELAY_MS = 10_000;
export const RELAY_ACK_SOON_MS = 50;
export const RELAY_ACK_SOON_RECORDS = 32;
export const RELAY_ACK_SOON_BYTES = 1024 * 1024;
/** Timer D. */
export const RELAY_DEAD_PEER_MS = 30_000;
/** Timer P. */
export const RELAY_PING_ACTIVE_MS = 30_000;
export const RELAY_PING_IDLE_MS = 300_000;
/** Timer Q. */
export const RELAY_PONG_WAIT_MS = 15_000;
/** Timer I. */
export const RELAY_HOST_IDLE_MS = 11 * 60_000;
export const RELAY_HOST_IDLE_WAITING_MS = 90_000;

/** Ceilings per direction, after which a pipe is replaced by a new handshake. */
export const RELAY_REKEY_RECORDS = 2 ** 20;
export const RELAY_REKEY_BYTES = 16 * 1024 ** 3;
export const RELAY_REKEY_MS = 24 * 60 * 60_000;
/** Three quarters of each: the client's pipe says a rekey is due. */
export const RELAY_REKEY_DUE_RECORDS = 786_432;
export const RELAY_REKEY_DUE_BYTES = 12 * 1024 ** 3;
export const RELAY_REKEY_DUE_MS = 18 * 60 * 60_000;

// ---------------------------------------------------------------------------
// The client's connect (sections 7 and 8)
// ---------------------------------------------------------------------------

/** Catch-up `open` and `pull` requests one client keeps outstanding. */
export const RELAY_CATCH_UP_CONCURRENCY = 2;
export const RELAY_CLIENT_HANDSHAKES_PER_ENDPOINT = 2;
export const RELAY_CLIENT_HANDSHAKE_WINDOW_MS = 60_000;
/** Every candidate failing for this long is reported as "could not verify". */
export const RELAY_COULD_NOT_VERIFY_MS = 60_000;
export const RELAY_COULD_NOT_VERIFY_RETRY_MS = 5 * 60_000;

// ---------------------------------------------------------------------------
// How a host proves itself to the service (section 9)
// ---------------------------------------------------------------------------

export const RELAY_HOST_ENROLL_PATH = '/auth/relay-host/enroll';
export const RELAY_HOST_CHALLENGE_PATH = '/auth/relay-host/challenge';
export const RELAY_HOST_TOKEN_PATH = '/auth/relay-host/token';
export const RELAY_HOST_UNENROLL_PATH = '/auth/relay-host/unenroll';
export const RELAY_HOST_REMOVE_PATH = '/auth/relay-host/remove';
export const RELAY_HOST_LIST_PATH = '/auth/relay-host/list';

export interface RelayHostEnrollRequest {
  hostId: string;
  name: string;
  signingPublicKey: string;
  noisePublicKey: string;
  bindingSignature: string;
  /** Device id of the caller, for a person to read in the list. Proves nothing; empty when absent. */
  enrolledByDevice?: string;
}
export interface RelayHostEnrollResponse {
  keyId: string;
  roomPath: string;
}

export interface RelayHostChallengeRequest {
  keyId: string;
}
export interface RelayHostChallengeResponse {
  /** Opaque to the host. */
  challenge: string;
  expiresInMs: number;
}

export interface RelayHostTokenRequest {
  challenge: string;
  signature: string;
  /** The host's current socket, whose deadline moves to the new token's expiry. */
  extendEndpoint?: string;
}
export interface RelayHostTokenResponse {
  /** Opaque to the host. */
  token: string;
  expiresInMs: number;
  roomPath: string;
  hostId: string;
}

export interface RelayHostUnenrollRequest {
  challenge: string;
  signature: string;
}
export interface RelayHostRemoveRequest {
  keyId: string;
}

export interface RelayEnrolledHost {
  keyId: string;
  hostId: string;
  name: string;
  noisePublicKey: string;
  enrolledAt: number;
  enrolledByDevice: string;
}
export interface RelayHostListResponse {
  hosts: RelayEnrolledHost[];
}

/** `code` of the error replies the specification names. */
export type RelayHostErrorCode =
  | 'badRequest'
  | 'badBinding'
  | 'conflict'
  | 'enrolledElsewhere'
  | 'tooManyHosts'
  | 'badChallenge'
  | 'badSignature'
  | 'notEnrolled'
  | (string & {});

export interface RelayHostErrorResponse {
  code: RelayHostErrorCode;
}

export const RELAY_MAX_ENROLLED_HOSTS = 64;

export const RELAY_BINDING_LABEL = 'nimbalyst-relay-bind-v1';
export const RELAY_HOST_ANSWER_LABEL = 'nimbalyst-relay-host-v1';
export type RelayHostPurpose = 'token' | 'unenroll';

/** Prefixes of a challenge and a token. The parts are joined by `~`. */
export const RELAY_CHALLENGE_PREFIX = 'nimrelaych_v1';
export const RELAY_TOKEN_PREFIX = 'nimrelay_v1';
export const RELAY_CHALLENGE_NONCE_BYTES = 16;
export const RELAY_CHALLENGE_LIFETIME_MS = 2 * 60_000;
export const RELAY_TOKEN_LIFETIME_MS = 6 * 60 * 60_000;
export const RELAY_TOKEN_RENEW_AFTER_MS = 5 * 60 * 60_000;
/** A host whose socket dropped uses its token again if more than this is left. */
export const RELAY_TOKEN_REUSE_MIN_LEFT_MS = 60_000;

/** Read only by the service. `exp` is in seconds. */
export interface RelayChallengeClaims {
  kid: string;
  keyId: string;
  nonce: string;
  exp: number;
}

/** Read only by the service. `iat` and `exp` are in seconds. */
export interface RelayTokenClaims {
  v: 1;
  kid: string;
  typ: 'relayHost';
  org: string;
  user: string;
  room: 'relay';
  hostId: string;
  keyId: string;
  noiseKey: string;
  iat: number;
  exp: number;
}

/** Limits of the endpoints. */
export const RELAY_HOST_IP_LIMIT = 5;
export const RELAY_HOST_IP_WINDOW_MS = 10_000;
export const RELAY_HOST_KEY_LIMIT = 30;
export const RELAY_HOST_KEY_WINDOW_MS = 60_000;
export const RELAY_HOST_USER_LIMIT = 10;
export const RELAY_HOST_USER_WINDOW_MS = 60_000;

/**
 * The bytes a host signs so that its signing key vouches for its host id and
 * its X25519 key. The host id is length-prefixed so no two pairs give the same
 * bytes.
 */
export function relayBindingMessage(hostId: string, noisePublicKey: Uint8Array): Uint8Array<ArrayBuffer> {
  if (noisePublicKey.length !== RELAY_PUBLIC_KEY_BYTES) throw new Error('A public key is 32 bytes');
  const host = new TextEncoder().encode(hostId);
  if (host.length > 0xffff) throw new Error('The host id is too long');
  const length = Uint8Array.of(host.length >> 8, host.length & 0xff);
  return concat([ascii(RELAY_BINDING_LABEL), ZERO, length, host, noisePublicKey]);
}

/**
 * The bytes a host signs to answer a challenge. The purpose and the origin are
 * inside, so an answer cannot be used for another act or at another service.
 */
export function relayHostAnswerMessage(
  purpose: RelayHostPurpose,
  origin: string,
  challenge: string
): Uint8Array<ArrayBuffer> {
  return concat([
    ascii(RELAY_HOST_ANSWER_LABEL), ZERO, ascii(purpose), ZERO, ascii(origin), ZERO, ascii(challenge),
  ]);
}

const ZERO = new Uint8Array(1);
const ascii = (text: string) => new TextEncoder().encode(text);

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Codes and admission (sections 12 to 14). Built by later slices.
// ---------------------------------------------------------------------------

/** Text before the base64url of a code. */
export const RELAY_CODE_PREFIX = 'nimbalyst-host:1:';
export const RELAY_CODE_KIND_INVITE = 0x01;
export const RELAY_CODE_KIND_TERMINAL = 0x02;
export const RELAY_CODE_MAX_ORIGIN_BYTES = 256;
export const RELAY_CODE_MAX_ROOM_PATH_BYTES = 256;
export const RELAY_CODE_MAX_HOST_ID_BYTES = 128;
export const RELAY_CODE_CHECKSUM_BYTES = 4;
export const RELAY_CODE_TOKEN_BYTES = 16;
export const RELAY_CODE_TOKEN_LIFETIME_MS = 5 * 60_000;
export const RELAY_MAX_LIVE_INVITES = 4;
/** Invalid code tokens one client key may present in a minute. */
export const RELAY_BAD_CODES_PER_KEY = 3;
export const RELAY_BAD_CODES_WINDOW_MS = 60_000;

export const RELAY_JOIN_COMMIT_LABEL = 'nimbalyst-join-commit-v1';
export const RELAY_JOIN_CODE_LABEL = 'nimbalyst-relay-join-v1';
/** Each side's contribution to the approval code. */
export const RELAY_JOIN_NONCE_BYTES = 16;
export const RELAY_JOIN_CODE_BITS = 30;
export const RELAY_JOIN_CODE_CHARS = 6;
/** Host nonces a host issues in any window, over every key and endpoint. */
export const RELAY_JOIN_BUDGET = 8;
export const RELAY_JOIN_BUDGET_WINDOW_MS = 10 * 60_000;
export const RELAY_JOIN_MAX_WAIT_MS = 5 * 60_000;
export const RELAY_JOIN_DENIED_MS = 60 * 60_000;

export const RELAY_LINK_POLL_MS = 5_000;
export const RELAY_LINK_MAX_TIMEOUT_S = 300;

// ---------------------------------------------------------------------------
// Device operations over a pipe (section 15). Built by later slices.
// ---------------------------------------------------------------------------

export const RELAY_CAPABILITY = 'relay.v1';
export const RELAY_DEVICES_CAPABILITY = 'devices.v1';

export type RelayDeviceOperation =
  | 'getRelayIdentity'
  | 'setRelay'
  | 'listDevices'
  | 'addDevice'
  | 'createInvite'
  | 'cancelInvite'
  | 'resolveJoin'
  | 'removeDevice';

export const RELAY_DEVICES_CHANGED = 'devicesChanged';
export type RelayDevicesChangedReason = 'added' | 'removed' | 'joinRequested' | 'joinResolved';

/** How an entry came to be on a host's allow-list. */
export type RelayDeviceAddedBy = 'ssh' | 'code' | 'approval' | 'terminal';

/** Error code for a device operation the caller's pipe may not ask for. */
export const RELAY_NOT_PERMITTED = 'notPermitted';
