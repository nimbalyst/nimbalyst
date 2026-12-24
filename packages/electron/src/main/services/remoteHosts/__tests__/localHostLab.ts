/**
 * A real `nimbalyst-node host` in this process, minus its socket and its
 * providers: the production local host (runtime, decision broker, responder)
 * over a temporary SQLite database, reached over the in-memory pipe, with a
 * fake turn runner. Prompts that start with "ask" raise one question and wait
 * for its answer; prompts that start with "hold" wait until stopped; anything
 * else ends at once. Every turn writes its prompt and one reply row.
 *
 * Test-only. It imports `packages/node` source by relative path because the
 * desktop has no runtime dependency on that package.
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryPipePair, type HostPipe, type MemoryPipePair } from '@nimbalyst/runtime/sync/hostSession/pipe';
import type { LiveDecisionHandle, ProviderAnswer, ProviderClosure } from '@nimbalyst/runtime/ai/server/decisionSink';
import { openDatabase } from '../../../../../../node/src/db/openDatabase';
import { createNodeSessionStore } from '../../../../../../node/src/store/NodeSessionStore';
import { createNodeAgentMessagesStore } from '../../../../../../node/src/store/NodeAgentMessagesStore';
import { createCommitNotifier, createPromptIdStamps, stampingPromptIds, withCommitNotifications, withPromptIds } from '../../../../../../node/src/serve/hostBackend';
import { createLocalHost } from '../../../../../../node/src/serve/startLocalHost';

type HostRunTurn = Parameters<typeof createLocalHost>[0]['runTurn'];
type HostParts = Parameters<typeof createLocalHost>[0];

/** One question, answered while its turn runs. */
class LabQuestion implements LiveDecisionHandle {
  readonly provider = 'claude-code';
  readonly generation = `gen-${randomUUID()}`;
  readonly kind = 'askUserQuestion';
  readonly title = 'Red or blue?';
  readonly request = { questions: [{ question: 'Red or blue?', options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: false }] };
  closed: ProviderClosure | null = null;
  readonly delivered: ProviderAnswer[] = [];
  private listeners = new Set<(closure: ProviderClosure) => void>();
  private answered!: () => void;
  readonly answeredPromise = new Promise<void>((resolve) => { this.answered = resolve; });
  constructor(readonly sessionId: string, readonly providerRequestId: string) {}
  deliver(answer: ProviderAnswer) {
    if (this.closed) return { outcome: 'notDelivered' as const, reason: 'closed' as const };
    this.delivered.push(answer);
    this.answered();
    return { outcome: 'accepted' as const };
  }
  onClosed(cb: (closure: ProviderClosure) => void) {
    if (this.closed) return () => {};
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }
  close(closure: ProviderClosure) {
    if (this.closed) return;
    this.closed = closure;
    for (const listener of [...this.listeners]) listener(closure);
    this.listeners.clear();
  }
}

export interface LabTurn { sessionId: string; prompt: string; outcome?: 'completed' | 'stopped' }

/**
 * Pass `directory` (already registered for cleanup) so nothing is allocated
 * before its cleanup exists. Whatever this allocated is released if it fails.
 */
export async function startLocalHostLab(options: { directory?: string; relay?(stateDir: string, host: { hostId: string; hostName: string }): ReturnType<NonNullable<HostParts['relay']>> } = {}) {
  const directory = options.directory ?? mkdtempSync(join(tmpdir(), 'nimbalyst-host-lab-'));
  try {
    return await startLabIn(directory, options.relay);
  } catch (error) {
    if (!options.directory) rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

async function startLabIn(directory: string, relay?: NonNullable<Parameters<typeof startLocalHostLab>[0]>['relay']) {
  const stateDir = join(directory, 'state');
  mkdirSync(stateDir, { mode: 0o700, recursive: true });
  const projectDir = join(directory, 'project');
  mkdirSync(projectDir, { recursive: true });
  const db = openDatabase(join(directory, 'nimbalyst.sqlite')).db;
  const sessionStore = createNodeSessionStore(db);
  const commits = createCommitNotifier();
  // The production host's prompt-id stamp, as `startLocalHost` installs it.
  const promptIds = createPromptIdStamps();
  const messages = withCommitNotifications(withPromptIds(createNodeAgentMessagesStore(db), promptIds), commits);
  const turns: LabTurn[] = [];
  const questions: LabQuestion[] = [];

  const runTurn: HostRunTurn = stampingPromptIds(promptIds, async (input) => {
    const turn: LabTurn = { sessionId: input.sessionId, prompt: input.prompt };
    turns.push(turn);
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    let wasStopped = false;
    let question: LabQuestion | undefined;
    input.onTurnStarted({ cancel: async () => { wasStopped = true; question?.close({ reason: 'aborted' }); stop(); } });
    await messages.create({ sessionId: input.sessionId, source: 'claude-code', direction: 'input', content: JSON.stringify({ prompt: input.prompt }), createdAt: new Date() });
    if (input.prompt.startsWith('ask')) {
      question = new LabQuestion(input.sessionId, `toolu_${questions.length + 1}`);
      questions.push(question);
      await input.decisionSink!.raise(question);
      await Promise.race([question.answeredPromise, stopped]);
      question.close({ reason: wasStopped ? 'aborted' : 'turnEnded' });
    } else if (input.prompt.startsWith('hold')) {
      await stopped;
    }
    await messages.create({ sessionId: input.sessionId, source: 'claude-code', direction: 'output', content: JSON.stringify({ type: 'text', content: `done: ${input.prompt}` }), createdAt: new Date() });
    turn.outcome = wasStopped ? 'stopped' : 'completed';
    return {};
  });

  let host: ReturnType<typeof createLocalHost>;
  try {
    host = createLocalHost({
      db, stateDir, commits, log: () => {},
      createSession: async (input) => {
        const id = randomUUID();
        await sessionStore.create({ id, workspaceId: input.projectId, provider: input.provider, metadata: input.metadata } as Parameters<typeof sessionStore.create>[0]);
        return { id };
      },
      runTurn,
      ...(relay ? { relay: (self) => relay(stateDir, self) } : {}),
    });
    await host.recover();
    host.relay?.start((pipe, origin) => host.attach(pipe, origin));
  } catch (error) {
    db.close();
    throw error;
  }

  /** Every pair handed to a client, newest last, with the frames the host received on it. */
  const pairs: MemoryPipePair[] = [];
  const received: Array<Array<{ type: string; sessionId?: string }>> = [];
  /** While set, connect attempts wait for it (or their abort) instead of connecting. */
  let gate: Promise<void> | null = null;
  const aborted: AbortSignal[] = [];

  const connect = (signal?: AbortSignal): Promise<HostPipe> => {
    const open = () => {
      const pair = createMemoryPipePair();
      pairs.push(pair);
      host.attach(pair.host, { route: 'local' });
      const frames: Array<{ type: string; sessionId?: string }> = [];
      received.push(frames);
      pair.host.onFrame((frame) => frames.push({ type: frame.type, ...(typeof (frame as { sessionId?: unknown }).sessionId === 'string' ? { sessionId: (frame as { sessionId: string }).sessionId } : {}) }));
      return pair.client;
    };
    if (!gate) return Promise.resolve(open());
    const waitFor = gate;
    return new Promise<HostPipe>((resolve, reject) => {
      const onAbort = () => { aborted.push(signal!); reject(new Error('connect aborted')); };
      signal?.addEventListener('abort', onAbort, { once: true });
      void waitFor.then(() => {
        if (signal?.aborted) return;
        signal?.removeEventListener('abort', onAbort);
        resolve(open());
      });
    });
  };

  let stopped = false;
  return {
    directory,
    projectDir,
    host,
    db,
    turns,
    questions,
    pairs,
    received,
    /** Open and close frames per connection, for one session. */
    opensAndCloses(sessionId: string): string[][] {
      return received.map((frames) => frames.filter((f) => (f.type === 'open' || f.type === 'close') && f.sessionId === sessionId).map((f) => f.type));
    },
    /** End the newest connection from the host side, as a dropped route would. */
    dropConnection(): void {
      pairs.at(-1)?.host.close({ code: 'closed', message: 'lab: dropped' });
    },
    aborted,
    connect,
    /** Hold every later connect attempt until the returned release is called. */
    holdConnects(): () => void {
      let release!: () => void;
      gate = new Promise<void>((resolve) => { release = resolve; });
      return () => { gate = null; release(); };
    },
    /** Drop the next frame to the client that matches, then close that connection. */
    loseNextReply(match: (frame: Record<string, unknown>) => boolean): void {
      const pair = pairs.at(-1);
      if (!pair) throw new Error('no connection to fault');
      pair.faults.dropNext('toClient', (frame) => match(frame as unknown as Record<string, unknown>), { thenClose: true });
    },
    async stop(remove = true) {
      if (stopped) return;
      stopped = true;
      await host.shutdown();
      await host.relay?.close();
      db.close();
      if (remove) rmSync(directory, { recursive: true, force: true });
    },
  };
}

export type LocalHostLab = Awaited<ReturnType<typeof startLabIn>>;
