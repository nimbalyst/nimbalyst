/**
 * A host process for the relay tests: the production startup, socket, recovery,
 * responder and relay over a real database, with a scripted turn where a
 * provider would run. Built and started by `relayHostLab.ts`.
 *
 * A prompt writes "<prompt>: working" and "<prompt>: done".
 */
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../db/openDatabase.js';
import { createCommitNotifier, withCommitNotifications } from '../serve/hostBackend.js';
import { createStderrLogger } from '../serve/log.js';
import { openLocalHost } from '../serve/startLocalHost.js';
import { createNodeAgentMessagesStore } from '../store/NodeAgentMessagesStore.js';
import { createNodeSessionStore } from '../store/NodeSessionStore.js';

const [stateDir, dbPath, schemaDir, developerOrigin] = process.argv.slice(2) as [string, string, string, string];

const running = await openLocalHost({
  stateDir,
  log: createStderrLogger(),
  relay: { developerOrigin },
  openNode: async () => {
    const db = openDatabase(dbPath, schemaDir, { exclusive: true }).db;
    const commits = createCommitNotifier();
    const sessions = createNodeSessionStore(db);
    const messages = withCommitNotifications(createNodeAgentMessagesStore(db), commits);
    const write = (sessionId: string, content: string) => messages.create({ sessionId, source: 'claude-code', direction: 'output', content, createdAt: new Date() });
    return {
      db, commits, close: () => db.close(),
      parts: {
        hostName: 'devbox',
        createSession: async (input) => {
          const id = randomUUID();
          await sessions.create({ id, workspaceId: input.projectId, provider: input.provider, ...(input.metadata ? { metadata: input.metadata } : {}) } as Parameters<typeof sessions.create>[0]);
          return { id };
        },
        runTurn: async (input) => {
          input.onTurnStarted({ cancel: async () => {} });
          await write(input.sessionId, `${input.prompt}: working`);
          await write(input.sessionId, `${input.prompt}: done`);
          return {};
        },
      },
    };
  },
});
process.once('SIGTERM', () => { void running.stop(); });
