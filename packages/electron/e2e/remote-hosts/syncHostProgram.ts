/**
 * A host process for `remote-host-sync.spec.ts`: the production startup,
 * socket, recovery, responder and relay over a real database, with a scripted
 * turn where a provider would run, so that nothing is paid for. Bundled and
 * started by the spec.
 *
 * A prompt that starts with "ask" raises one question and ends once it is
 * answered; any other ends at once. Every turn started is a line in
 * `turns.log` in the state folder, with the prompt and the answer.
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LiveDecisionHandle, ProviderAnswer, ProviderClosure } from '@nimbalyst/runtime/ai/server/decisionSink';
import { openDatabase } from '../../../node/src/db/openDatabase';
import { createCommitNotifier, createPromptIdStamps, stampingPromptIds, withCommitNotifications, withPromptIds } from '../../../node/src/serve/hostBackend';
import { createStderrLogger } from '../../../node/src/serve/log';
import { openLocalHost } from '../../../node/src/serve/startLocalHost';
import { createNodeAgentMessagesStore } from '../../../node/src/store/NodeAgentMessagesStore';
import { createNodeSessionStore } from '../../../node/src/store/NodeSessionStore';

const [stateDir, dbPath, schemaDir, developerOrigin] = process.argv.slice(2);
const note = (line: string) => appendFileSync(join(stateDir, 'turns.log'), `${line}\n`);

function question(sessionId: string) {
  const listeners = new Set<(closure: ProviderClosure) => void>();
  let done!: (answer: ProviderAnswer) => void;
  const answered = new Promise<ProviderAnswer>((resolve) => { done = resolve; });
  const handle: LiveDecisionHandle & { closed: ProviderClosure | null } = {
    provider: 'claude-code', generation: `gen-${randomUUID()}`, sessionId, providerRequestId: `toolu_${randomUUID()}`, kind: 'askUserQuestion', title: 'Red or blue?',
    request: { questions: [{ question: 'Red or blue?', header: 'Colour', options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cool' }], multiSelect: false }] },
    closed: null,
    deliver(answer) { done(answer); return { outcome: 'accepted' }; },
    onClosed(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
  return { handle, answered, end() { handle.closed = { reason: 'turnEnded' }; for (const cb of listeners) cb(handle.closed); } };
}

const running = await openLocalHost({
  stateDir,
  log: createStderrLogger(),
  relay: { developerOrigin },
  openNode: async () => {
    const db = openDatabase(dbPath, schemaDir, { exclusive: true }).db;
    const commits = createCommitNotifier();
    const stamps = createPromptIdStamps();
    const sessions = createNodeSessionStore(db);
    const messages = withCommitNotifications(withPromptIds(createNodeAgentMessagesStore(db), stamps), commits);
    return {
      db, commits, close: () => db.close(),
      parts: {
        hostName: 'devbox',
        createSession: async (input) => {
          const id = randomUUID();
          await sessions.create({ id, workspaceId: input.projectId, provider: input.provider, title: 'Colours', ...(input.metadata ? { metadata: input.metadata } : {}) } as Parameters<typeof sessions.create>[0]);
          return { id };
        },
        runTurn: stampingPromptIds(stamps, async (input) => {
          const write = (direction: 'input' | 'output', content: object) => messages.create({ sessionId: input.sessionId, source: 'claude-code', direction, content: JSON.stringify(content), createdAt: new Date() });
          note(`turn ${input.prompt}`);
          input.onTurnStarted({ cancel: async () => {} });
          await write('input', { prompt: input.prompt });
          if (input.prompt.startsWith('ask')) {
            const asked = question(input.sessionId);
            await input.decisionSink!.raise(asked.handle);
            note(`answer ${JSON.stringify(await asked.answered)}`);
            asked.end();
          }
          await write('output', { type: 'text', content: `Finished: ${input.prompt}` });
          return {};
        }),
      },
    };
  },
});
process.once('SIGTERM', () => { void running.stop(); });
