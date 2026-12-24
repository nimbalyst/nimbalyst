import type { HostFrame, HostOperationStatus, HostTranscriptEntry } from '@nimbalyst/collab-protocol';

import { createMemoryHostClientStore, type HostClient, type HostClientEvent, type HostClientStore, type MemoryHostClientStore } from '../../hostClient';
import { createHostResponder, type HostBackend } from '../../hostResponder';
import type { HostPipe } from '../../pipe';
import { createFixedKeyPolicy, createRelayAcceptor, type AdmissionPolicy } from '../acceptor';
import { createRelayHostClient, type RelayHostClientOptions, type RelayHostRecord } from '../clientTransport';
import { createRelayDevice, type RelayAccess } from '../device';
import { RelayKeyPair, encodeRelayPublicKey, relayKeyId } from '../keys';
import type { FakeClock } from './fakeClock';
import type { Forwarder } from './forwarder';

/**
 * A real client and a real responder joined by the relay modules through the
 * test forwarder, over a host whose "disk" outlives its process.
 */

export const ORIGIN = 'https://relay.example.test';
export const ACCESS: RelayAccess = { origin: ORIGIN, roomPath: '/sync/org:o:user:u:relay', token: 't' };
export const HOST_DEVICE = 'host_1';

/** What survives a crash. */
export interface Disk {
  hostId: string;
  epoch: string;
  rows: Map<string, HostTranscriptEntry[]>;
  prompts: Map<string, { sessionId: string; status: 'running' | 'completed' | 'interrupted' }>;
  /** Every time a prompt was run, by id. */
  executions: string[];
  seq: number;
}

export function createDisk(sessions: Record<string, number> = { s1: 0 }): Disk {
  const disk: Disk = { hostId: 'host-lab', epoch: 'm:lab', rows: new Map(), prompts: new Map(), executions: [], seq: 0 };
  for (const [sessionId, count] of Object.entries(sessions)) {
    disk.rows.set(sessionId, []);
    for (let i = 0; i < count; i++) appendRow(disk, sessionId, `old ${i}`);
  }
  return disk;
}

export function appendRow(disk: Disk, sessionId: string, content: string): void {
  disk.seq += 1;
  disk.rows.get(sessionId)!.push({ seq: disk.seq, createdAt: 1_000 + disk.seq, source: 'claude-code', direction: 'output', content, hidden: false });
}

export interface TestHostOptions {
  clock: FakeClock;
  room: Forwarder;
  disk: Disk;
  identity: RelayKeyPair;
  allowed: RelayKeyPair[];
  bootId: string;
  backend?: Partial<HostBackend>;
  policy?: (base: AdmissionPolicy) => AdmissionPolicy;
  /** How long a prompt runs. */
  turnMs?: number;
}

/** One host process. */
export function startHost(options: TestHostOptions) {
  const { clock, room, disk, identity, bootId } = options;
  let alive = true;
  const committed = new Set<(sessionId: string) => void>();
  const stateChanged = new Set<(sessionId: string) => void>();
  const received: HostFrame[] = [];

  /** Commit rows and tell whoever listens, as the host's own store does. */
  function write(sessionId: string, content: string): void {
    appendRow(disk, sessionId, content);
    for (const cb of committed) cb(sessionId);
  }

  // Whatever ran when the last process died did not finish.
  for (const prompt of disk.prompts.values()) if (prompt.status === 'running') prompt.status = 'interrupted';

  const rows = (sessionId: string) => disk.rows.get(sessionId) ?? [];
  const backend: HostBackend = {
    hostId: disk.hostId, hostName: 'lab', version: '0', platform: 'test', capabilities: ['transcript.v1'], decisionKinds: ['askUserQuestion'],
    epoch: () => disk.epoch,
    transcript: {
      headSeq: (id) => rows(id).at(-1)?.seq ?? 0,
      readAfter: (id, after, limit) => rows(id).filter((row) => row.seq > after).slice(0, limit),
      readBefore: (id, before, limit) => rows(id).filter((row) => row.seq < before).slice(-limit),
      hasRow: (id, seq, createdAt) => rows(id).some((row) => row.seq === seq && row.createdAt === createdAt),
    },
    hasSession: (id) => disk.rows.has(id),
    getSessionState: (sessionId) => ({ sessionId, status: 'idle', turn: null, queue: [], queueTotal: 0, lastTurn: null, headSeq: rows(sessionId).at(-1)?.seq ?? 0 }),
    listQueue: () => ({ queue: [] }) as never,
    listProjects: async () => ({ projects: [] }),
    registerProject: async () => ({ projectId: 'p', created: true }) as never,
    listSessions: async () => ({ sessions: [] }) as never,
    createSession: async () => ({ sessionId: 's1', created: true }),
    async submitPrompt(request) {
      const known = disk.prompts.get(request.promptId);
      if (known) return { promptId: request.promptId, status: known.status, duplicate: true };
      // Recorded and started in one step, as the host's transaction does.
      const prompt = { sessionId: request.sessionId, status: 'running' as const };
      disk.prompts.set(request.promptId, prompt);
      disk.executions.push(request.promptId);
      write(request.sessionId, `${request.promptId}: started`);
      clock.setTimer(() => {
        if (!alive) return;
        disk.prompts.set(request.promptId, { ...prompt, status: 'completed' });
        write(request.sessionId, `${request.promptId}: done`);
        for (const cb of stateChanged) cb(request.sessionId);
      }, options.turnMs ?? 500);
      return { promptId: request.promptId, status: 'running', duplicate: false };
    },
    cancelPrompt: async () => ({ status: 'cancelled' }) as never,
    stop: async () => ({ stopped: false, status: 'completed' }) as never,
    getOperationStatus: async (request) => ({
      results: request.ops.map((op): HostOperationStatus => {
        if (op.op !== 'submitPrompt') return { op: 'createSession', requestId: '', recorded: false } as HostOperationStatus;
        const known = disk.prompts.get(op.promptId);
        return (known ? { op: 'submitPrompt', promptId: op.promptId, recorded: true, status: known.status } : { op: 'submitPrompt', promptId: op.promptId, recorded: false }) as HostOperationStatus;
      }),
    }),
    onSessionStateChanged(cb) { stateChanged.add(cb); return () => stateChanged.delete(cb); },
    onTranscriptCommitted(cb) { committed.add(cb); return () => committed.delete(cb); },
    ...options.backend,
  };
  const responder = createHostResponder({ backend, bootId, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const pipes: HostPipe[] = [];
  /** The same pipes by address, with when each was handed up. */
  const attached: Array<{ endpoint: string; pipe: string; at: number; closed(): boolean }> = [];
  /** Every time the relay socket went, with what the device was told. */
  const downs: Array<Record<string, unknown>> = [];
  /** Every pipe that ended here, with how. */
  const ended: Array<Record<string, unknown>> = [];

  /** A socket and an acceptor of this process. One is what a host has; a second is a socket the service has not dropped. */
  function connect() {
    const relay = createRelayDevice({
      access: async () => ACCESS, device: HOST_DEVICE, kind: 'host', name: () => 'devbox', clock, random: () => 0,
      log: (event, fields) => { if (event === 'relay-down') downs.push(fields!); },
      socket: room.socketFor({ auth: 'host', hostId: HOST_DEVICE, keyId: relayKeyId(identity.publicKey), noiseKey: encodeRelayPublicKey(identity.publicKey) }),
    });
    const base = createFixedKeyPolicy(options.allowed.map((key) => key.publicKey));
    const acceptor = createRelayAcceptor({
      relay, identity, hostName: () => 'devbox', policy: options.policy?.(base) ?? base,
      log: (event, fields) => { if (event === 'relay-pipe-ended') ended.push(fields!); },
      onPipe(pipe, peer) {
        pipes.push(pipe);
        attached.push({ endpoint: peer.endpoint, pipe: peer.pipe, at: clock.now(), closed: () => pipe.closed });
        responder.attach({
          get closed() { return pipe.closed; },
          send: pipe.send,
          onFrame: (cb) => pipe.onFrame((frame) => { received.push(frame); cb(frame); }),
          onClose: pipe.onClose,
          close: pipe.close,
        });
      },
    });
    relay.start();
    return { relay, acceptor };
  }
  const main = connect();

  return {
    ...main, responder, backend, disk, bootId, pipes, attached, downs, ended, received, write, connect,
    /** The process dies: nothing is said, its timers stop, its socket is cut. */
    crash() {
      alive = false;
      const endpoint = main.relay.link()?.endpoint;
      const socket = room.sockets().find((one) => one.endpoint === endpoint);
      main.relay.stop();
      socket?.close(1006);
      committed.clear();
      stateChanged.clear();
      responder.close();
    },
    endpoint: () => main.relay.link()!.endpoint,
    types: () => received.map((frame) => frame.type),
  };
}
export type TestHost = ReturnType<typeof startHost>;

export interface TestClient {
  client: HostClient;
  store: MemoryHostClientStore;
  events: HostClientEvent[];
  relay: ReturnType<typeof createRelayDevice>;
  /** Codes of the failures on `connecting` and `unreachable`, as they were shown. */
  failures(): string[];
}

export function startClient(options: {
  clock: FakeClock;
  room: Forwarder;
  identity: RelayKeyPair;
  hostKey: RelayKeyPair;
  store?: MemoryHostClientStore;
  record?: Partial<RelayHostRecord>;
  extra?: Partial<RelayHostClientOptions>;
  device?: string;
}): TestClient {
  const { clock, room } = options;
  const store = options.store ?? createMemoryHostClientStore();
  const relay = createRelayDevice({ access: async () => ACCESS, device: options.device ?? 'desktop-1', kind: 'desktop', name: () => 'Desk', clock, random: () => 0, socket: room.socketFor({ auth: 'user' }) });
  relay.start();
  const client = createRelayHostClient({
    relay, identity: options.identity, allowedOrigin: ORIGIN, name: 'Desk', kind: 'desktop',
    host: { origin: ORIGIN, noiseKey: encodeRelayPublicKey(options.hostKey.publicKey), find: { keyId: relayKeyId(options.hostKey.publicKey) }, label: 'lab', ...options.record },
    store: store as HostClientStore, client: { name: 't', version: '0', instanceId: 't' }, now: clock.now, random: () => 0,
    renders: { decisionKinds: ['askUserQuestion'] },
    ...options.extra,
  });
  const events: HostClientEvent[] = [];
  client.onEvent((event) => events.push(event));
  return {
    client, store, events, relay,
    failures: () => events.flatMap((event) => (event.type === 'status' && 'lastFailure' in event.status && event.status.lastFailure ? [event.status.lastFailure.code] : [])),
  };
}
