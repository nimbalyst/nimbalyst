// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createRunManagerClient, type RunManagerClientDeps } from '../dashboardRunManagerClient';

const consent = { runTarget: 'reviews', command: 'node collectors/reviews.mjs', cwd: null, env: {}, scripts: [], timeoutMs: 30_000 };

function deps(overrides: Partial<RunManagerClientDeps> = {}) {
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const base: RunManagerClientDeps = {
    unavailableReason: () => null,
    enabled: () => true,
    trusted: async () => true,
    resolveModule: async () => ({ extensionId: 'com.nimbalyst.run', moduleId: 'run-manager', start: async () => ({ status: 'running' }) }),
    projectPath: async workspace => workspace,
    runningModule: () => true,
    request: async (_project, method, params) => {
      requests.push({ method, params });
      return method === 'host_run_once' ? { status: 'succeeded' } : { ok: true };
    },
    ...overrides,
  };
  return { deps: base, requests };
}

describe('Run Manager client for dashboard collectors', () => {
  it('sends nothing when the run is withdrawn while trust, module or path resolution is in progress', async () => {
    for (const stage of ['trusted', 'resolveModule', 'projectPath'] as const) {
      const controller = new AbortController();
      const { deps: d, requests } = deps();
      const original = d[stage] as (...args: any[]) => Promise<unknown>;
      (d as any)[stage] = async (...args: any[]) => {
        controller.abort();
        return original(...args);
      };
      const result = await createRunManagerClient(d).run('/p', consent, controller.signal);
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining('withdrawn') });
      expect(requests.filter(item => item.method === 'host_run_once')).toEqual([]);
    }
  });

  it('reports collectors unavailable without starting the module or sending anything when the platform cannot run them', async () => {
    const start = vi.fn(async () => ({ status: 'running' }));
    const { deps: d, requests } = deps({
      unavailableReason: () => 'Collectors cannot run in the background on Windows yet.',
      resolveModule: async () => ({ extensionId: 'com.nimbalyst.run', moduleId: 'run-manager', start }),
    });
    const client = createRunManagerClient(d);
    expect(await client.describe('/p', 'reviews')).toMatchObject({ ok: false, message: 'Collectors cannot run in the background on Windows yet.' });
    expect(await client.run('/p', consent, new AbortController().signal)).toMatchObject({ ok: false, message: 'Collectors cannot run in the background on Windows yet.' });
    expect(requests).toEqual([]);
    expect(start).not.toHaveBeenCalled();
  });

  it('cancels an owned run without the trust and enablement checks a start needs, and never starts the module to cancel', async () => {
    const controller = new AbortController();
    let release!: () => void;
    const start = vi.fn(async () => ({ status: 'running' }));
    const { deps: d, requests } = deps({
      resolveModule: async () => ({ extensionId: 'com.nimbalyst.run', moduleId: 'run-manager', start }),
      request: async (_project, method, params) => {
        requests.push({ method, params });
        if (method === 'host_run_once') await new Promise<void>(resolve => { release = resolve; });
        return method === 'host_run_once' ? { status: 'cancelled' } : { ok: true };
      },
    });
    const running = createRunManagerClient(d).run('/p', consent, controller.signal);
    await new Promise(resolve => setTimeout(resolve, 5));
    d.trusted = async () => false;
    d.enabled = () => false;
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 5));
    const runId = requests.find(item => item.method === 'host_run_once')!.params.runId;
    expect(requests.find(item => item.method === 'host_cancel_run')?.params).toEqual({ runId });
    expect(start).toHaveBeenCalledTimes(1);
    release();
    expect(await running).toMatchObject({ ok: false });
  });
});
