// @vitest-environment node
import { expect, it, vi } from 'vitest';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

const { updateMetadata, getSession } = vi.hoisted(() => ({
  updateMetadata: vi.fn(async (_id: string, _payload: any) => {}),
  getSession: vi.fn(async (_id: string): Promise<any> => null),
}));
vi.mock('../../../../storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { updateMetadata, get: getSession },
}));

import { TeammateManager, type TeammateManagerDeps } from '../TeammateManager';
import { beginCommitProposalCall } from '../../commitProposalInFlight';

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

// #1682: a teammate message interrupting the lead mid-commit makes the SDK report a rejection.
it('holds a teammate message to the lead until the in-flight commit call settles', async () => {
  const interruptWithMessage = vi.fn(async () => {});
  const manager = new TeammateManager({
    logNonBlocking: vi.fn(),
    emit: vi.fn(),
    interruptWithMessage,
  } as unknown as TeammateManagerDeps);
  const end = beginCommitProposalCall('lead');

  (manager as any).deliverMessageToLead('lead', 'agent-1', 'alice', 'done with the tests', 'done');
  await flush();
  expect(interruptWithMessage).not.toHaveBeenCalled();

  end();
  await flush();
  expect(interruptWithMessage).toHaveBeenCalledTimes(1);
  expect(interruptWithMessage).toHaveBeenCalledWith(expect.stringContaining('done with the tests'));
});

// Removing a teammate read and rewrote the team file without the lock that adding one takes.
it('keeps every removal when several teammates are removed from the team file at once', async () => {
  const fs = await import('fs');
  const os = await import('os');
  const path = await import('path');
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-team-'));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    const teamDir = path.join(configDir, 'teams', 'crew');
    fs.mkdirSync(teamDir, { recursive: true });
    const configPath = path.join(teamDir, 'config.json');
    const members = ['a', 'b', 'c', 'd', 'e', 'f'].map(agentId => ({ agentId, name: agentId }));
    fs.writeFileSync(configPath, JSON.stringify({ members }));
    const manager = new TeammateManager({ logNonBlocking: vi.fn(), emit: vi.fn() } as unknown as TeammateManagerDeps);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await Promise.all(['a', 'b', 'c', 'd', 'e'].map(id => (manager as any).removeTeammateFromConfig('crew', id)));
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
    const left = JSON.parse(fs.readFileSync(configPath, 'utf-8')).members.map((m: any) => m.agentId);
    expect(left).toEqual(['f']);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// The teammate update spread the whole metadata it read back into the write,
// undoing any other key changed while it ran.
it('writes only currentTeammates when the teammate list changes', async () => {
  getSession.mockResolvedValue({ metadata: { currentTeammates: [], currentTasks: ['stale'], phase: 'planning' } });
  const manager = new TeammateManager({ logNonBlocking: vi.fn(), emit: vi.fn() } as unknown as TeammateManagerDeps);
  await manager.emitTeammateUpdate('s1');
  expect(updateMetadata).toHaveBeenCalledTimes(1);
  expect(Object.keys(updateMetadata.mock.calls[0][1].metadata)).toEqual(['currentTeammates']);
});
