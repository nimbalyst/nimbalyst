/**
 * Numbers this side chooses for itself. None is on the wire: every value both
 * sides must agree on is in `@nimbalyst/collab-protocol`. Kept together so the
 * whole of a device's timing outside the specification can be read in one place.
 */

/**
 * Between two attempts to open the relay socket: doubling from the first to
 * the last, each times a random 50 to 100 percent so that devices dropped
 * together do not return together.
 */
export const RELAY_SOCKET_RETRY_MIN_MS = 1_000;
export const RELAY_SOCKET_RETRY_MAX_MS = 60_000;
/** A socket that lasted this long starts the next schedule from its first step. */
export const RELAY_SOCKET_STABLE_MS = 60_000;
/** From asking for a socket until the room's first message. */
export const RELAY_SOCKET_OPEN_TIMEOUT_MS = 15_000;
/**
 * How long nothing may arrive after a keepalive before the socket is taken for
 * dead. Long, because on a slow uplink the keepalive waits behind the data
 * already handed to the system.
 */
export const RELAY_KEEPALIVE_ANSWER_MS = 45_000;
/** The same when there is a reason to doubt the socket (the network changed, no host answered). */
export const RELAY_SOCKET_PROBE_MS = 15_000;

/** A connect waits this long for the device's own socket; under the client's 30 s for a whole attempt. */
export const RELAY_CONNECT_SOCKET_WAIT_MS = 15_000;
/** For `hello` on each of several candidates, before the ones that answered are compared. */
export const RELAY_PROBE_HELLO_MS = 5_000;
/** A host appearing starts an attempt at once, but not more often than this. */
export const RELAY_ROSTER_WAKE_MIN_MS = 5_000;

/** `end()` on a pipe with bytes still waiting for the window: how long they may take to leave. */
export const RELAY_FLUSH_MS = 5_000;

/**
 * Of a minute's frames and bytes, what stream data leaves for everything else
 * (handshakes, acknowledgements, pings, closes), so a long transfer on one
 * pipe cannot delay another pipe's ping past the time its answer is due.
 */
export const RELAY_PACE_RESERVED_FRAMES = 200;
export const RELAY_PACE_RESERVED_BYTES = 1024 * 1024;

/** Unknown (endpoint, pipe) pairs remembered so each gets one reset in 10 seconds. */
export const RELAY_UNKNOWN_PAIRS = 1_024;
