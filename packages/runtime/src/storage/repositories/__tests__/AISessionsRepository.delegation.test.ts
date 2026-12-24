// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { AISessionsRepository } from '../AISessionsRepository';
import type { SessionStore, CreateSessionPayload } from '../../../ai/adapters/sessionStore';

it('persists delegation ancestry on spawned sessions and forks, without copying the source request or restricting ordinary children', async () => {
  const rows = new Map<string, CreateSessionPayload>([
    ['delegated', { id: 'delegated', provider: 'test', workspaceId: '/p', metadata: { projectAsk: { sourceSessionId: 'hub' } } }],
    ['ordinary', { id: 'ordinary', provider: 'test', workspaceId: '/p' }],
  ]);
  const create = vi.fn(async (row: CreateSessionPayload) => { rows.set(row.id, row); });
  AISessionsRepository.setStore({ get: async (id: string) => rows.get(id) ?? null, create } as unknown as SessionStore);
  for (const [id, link] of [['child', { createdBySessionId: 'delegated' }], ['fork', { branchedFromSessionId: 'delegated' }], ['grandchild', { createdBySessionId: 'child' }]] as const) {
    await AISessionsRepository.create({ id, ...link, provider: 'test', workspaceId: '/p', metadata: { effortLevel: 'high' } });
    expect(rows.get(id)?.metadata).toEqual({ effortLevel: 'high', projectDelegated: true });
  }
  rows.delete('delegated');
  expect(rows.get('child')?.metadata?.projectDelegated).toBe(true);
  await AISessionsRepository.create({ id: 'normal-child', createdBySessionId: 'ordinary', provider: 'test', workspaceId: '/p' });
  expect(rows.get('normal-child')?.metadata).toBeUndefined();
});
