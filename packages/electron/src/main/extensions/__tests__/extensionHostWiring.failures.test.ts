// @vitest-environment node
import { expect, it, vi } from 'vitest';

const track = vi.hoisted(() => vi.fn());
vi.mock('../../services/analytics/failureTelemetry', () => ({ trackExtensionStartFailed: track }));
vi.mock('../../utils/logger', () => ({ logger: { main: { warn: vi.fn(), error: vi.fn() } } }));
vi.mock('../../utils/workspaceIdentity', () => ({ sameWorkspaceIdentity: () => true }));
vi.mock('../../services/extensionSessions/extensionSessionsService', () => ({ setOwnedSessionEventSink: vi.fn() }));
vi.mock('../backendTerminals', () => ({ setBackendTerminalEventSink: vi.fn(), stopBackendTerminalsForModule: async () => {} }));
vi.mock('../backendPanelBadges', () => ({ clearBackendPanelGutterBadgesForModule: vi.fn(), registerBackendPanelBadgeHandlers: vi.fn() }));

import { installExtensionHostWiring } from '../extensionHostWiring';

it('tells a module that never started from one that died, and ignores a normal stop', () => {
  let change: (handle: any) => void = () => {};
  installExtensionHostWiring({ listModules: () => [], onStateChanged: (listener) => { change = listener; } });
  const enter = (status: string) =>
    change({ extensionId: 'com.nimbalyst.git', moduleId: 'm', workspacePath: '/w', state: { status, exitCode: 1 } });

  ['starting', 'crashed', 'starting', 'running', 'crashed', 'starting', 'running', 'stopped', 'starting', 'crashed'].forEach(enter);
  expect(track.mock.calls.map(([input]) => input.phase)).toEqual(['start', 'running', 'start']);
});
