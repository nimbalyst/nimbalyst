// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  createPromptImageRetentionController,
  type PromptImageChunkRequest,
  type PromptImageChunkResult,
  type PromptImageRetentionRunner,
} from '../promptImageRetentionController';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-11T12:00:00.000Z');

function chunk(partial: Partial<PromptImageChunkResult>): PromptImageChunkResult {
  return {
    scannedRows: 0,
    rowsRewritten: 0,
    payloadCopies: 0,
    payloadBytes: 0,
    imageKeys: [],
    sessionIds: [],
    deferredIds: [],
    deferralFull: false,
    rowsProbed: 0,
    rowsLoaded: 0,
    matchedIds: [],
    anchor: null,
    lastId: 0,
    maxId: 500,
    done: true,
    ...partial,
  };
}

/** Two bounded requests per pass, the second one finishing the walk. */
function scriptedRunner() {
  const calls: PromptImageChunkRequest[] = [];
  const runner: PromptImageRetentionRunner = {
    promptImageRetentionChunk: vi.fn(async (req: PromptImageChunkRequest) => {
      calls.push(req);
      if (req.ids) {
        // Apply over the previewed rows: the same three rows, all still eligible.
        return chunk({
          rowsRewritten: req.mode === 'apply' ? req.ids.length : 0,
          payloadCopies: 4,
          payloadBytes: 4000,
          imageKeys: ['a', 'a', 'b', 'a'],
          sessionIds: ['s1', 's2'],
          matchedIds: [...req.ids],
          lastId: req.ids[req.ids.length - 1] ?? 0,
          maxId: 0,
          done: true,
        });
      }
      const first = req.startAfterId === 0;
      return chunk({
        matchedIds: first ? [10, 20] : [400],
        scannedRows: first ? 300 : 200,
        rowsRewritten: req.mode === 'apply' ? (first ? 2 : 1) : 0,
        payloadCopies: first ? 3 : 1,
        payloadBytes: first ? 3000 : 1000,
        // The same picture saved twice in one request and once more in the next.
        imageKeys: first ? ['a', 'a', 'b'] : ['a'],
        sessionIds: first ? ['s1', 's2'] : ['s2'],
        lastId: first ? 300 : 500,
        done: !first,
      });
    }),
  };
  return { runner, calls };
}

function makeController(overrides: Partial<Parameters<typeof createPromptImageRetentionController>[0]> = {}) {
  const { runner, calls } = scriptedRunner();
  const ensureVerifiedBackup = vi.fn(async () => ({ ok: true as const }));
  const hasVerifiedBackupSince = vi.fn(async () => true);
  const invalidateSessions = vi.fn(async () => {});
  let now = NOW;
  let idSeq = 0;
  const controller = createPromptImageRetentionController({
    getRunner: () => runner,
    ensureVerifiedBackup,
    hasVerifiedBackupSince,
    invalidateSessions,
    now: () => now,
    newId: () => `p${++idSeq}`,
    sleep: async () => {},
    ...overrides,
  });
  return {
    controller,
    runner,
    calls,
    ensureVerifiedBackup,
    hasVerifiedBackupSince,
    invalidateSessions,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('prompt image retention controller', () => {
  it('runs exactly the scope the preview counted, then forgets the preview', async () => {
    const { controller, calls, invalidateSessions, ensureVerifiedBackup } = makeController();

    const preview = await controller.preview({ retentionDays: 90 });
    expect(preview).toEqual({
      success: true,
      previewId: 'p1',
      imageCount: 2,
      payloadCopies: 4,
      payloadBytes: 4000,
      retentionDays: 90,
      cutoffIso: new Date(NOW - 90 * DAY).toISOString(),
    });
    // The preview walk is read-only and fixes the high-water id on its first request.
    expect(calls.map((c) => [c.mode, c.startAfterId, c.maxId])).toEqual([
      ['preview', 0, undefined],
      ['preview', 300, 500],
    ]);

    const result = await controller.run({ previewId: preview.previewId! });
    expect(result).toMatchObject({ success: true, imageCount: 2, payloadCopies: 4, payloadBytes: 4000, rowsRewritten: 3 });
    // The backup must postdate the moment the preview fixed its ceiling, so
    // every row in scope -- including one imported with an old date just
    // before the preview -- is in it.
    expect(ensureVerifiedBackup).toHaveBeenCalledWith(NOW);
    // Apply touches exactly the rows the preview counted, by id, at the
    // preview's cutoff -- no second range walk that could pick up rows whose
    // session went idle after the preview.
    const applies = calls.filter((c) => c.mode === 'apply');
    expect(applies.map((c) => [c.ids, c.cutoffIso, c.deferIneligible ?? false])).toEqual([
      [[10, 20, 400], preview.cutoffIso, false],
    ]);
    expect(invalidateSessions).toHaveBeenCalledWith(['s1', 's2']);

    const again = await controller.run({ previewId: preview.previewId! });
    expect(again).toMatchObject({ success: false, imageCount: 0, payloadBytes: 0 });
    expect(again.error).toMatch(/preview/i);
  });

  it('removes nothing when a backup cannot be verified', async () => {
    const ensureVerifiedBackup = vi.fn(async () => ({ ok: false as const, error: 'verification failed: disk I/O' }));
    const { controller, calls, invalidateSessions } = makeController({ ensureVerifiedBackup });

    const preview = await controller.preview({ retentionDays: 30 });
    const result = await controller.run({ previewId: preview.previewId! });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/backup/i);
    expect(calls.some((c) => c.mode === 'apply')).toBe(false);
    expect(invalidateSessions).not.toHaveBeenCalled();
  });

  it('rejects an expired preview and a superseded one', async () => {
    const { controller, advance, calls } = makeController();
    const first = await controller.preview({ retentionDays: 30 });
    const second = await controller.preview({ retentionDays: 180 });

    const superseded = await controller.run({ previewId: first.previewId! });
    expect(superseded.success).toBe(false);

    advance(16 * 60 * 1000);
    const expired = await controller.run({ previewId: second.previewId! });
    expect(expired.success).toBe(false);
    expect(expired.error).toMatch(/expired|preview/i);
    expect(calls.some((c) => c.mode === 'apply')).toBe(false);
  });

  it('refuses a window outside 30, 90 or 180 days', async () => {
    const { controller, calls } = makeController();
    for (const retentionDays of [0, 7, -30, Number.NaN]) {
      const res = await controller.preview({ retentionDays });
      expect(res).toMatchObject({ success: false, imageCount: 0, payloadBytes: 0 });
    }
    expect(calls).toHaveLength(0);
  });

  it('serializes: a second request while one is walking is refused, not queued', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const runner: PromptImageRetentionRunner = {
      promptImageRetentionChunk: vi.fn(async () => {
        await gate;
        return chunk({ done: true });
      }),
    };
    const { controller } = makeController({ getRunner: () => runner });

    const pending = controller.preview({ retentionDays: 30 });
    const busy = await controller.preview({ retentionDays: 90 });
    expect(busy.success).toBe(false);
    expect(busy.error).toMatch(/already running/i);
    release();
    expect((await pending).success).toBe(true);
  });

  it('answers unsupported, with zero counts, when the backend has no image pass', async () => {
    const { controller } = makeController({ getRunner: () => null });
    expect(await controller.preview({ retentionDays: 30 })).toMatchObject({
      success: false,
      unsupported: true,
      imageCount: 0,
      payloadBytes: 0,
    });
    expect(await controller.run({ previewId: 'p1' })).toMatchObject({ success: false, unsupported: true });
  });

  it('scheduled pass does nothing at Forever', async () => {
    const { controller, calls } = makeController();
    const state = { cursor: 120, deferred: [] as number[], anchor: null, pending: null };
    expect(await controller.runScheduled({ retentionDays: 0, state, persist: () => {}, shouldContinue: () => true })).toMatchObject({ ran: false });
    expect(calls).toHaveLength(0);
  });
});

/**
 * A table seen through the runner: range requests cover two halves of
 * (startAfterId, ceiling]; `eligible` ids qualify now, `deferrable` ids hold an
 * image that does not qualify yet. Anchors are stable unless `restored`.
 */
function tableRunner(eligible: number[], deferrable: number[], opts: { restored?: boolean; ceiling?: number } = {}) {
  const calls: PromptImageChunkRequest[] = [];
  const anchorFor = (id: number) => (id > 0
    ? { id, createdAt: opts.restored ? '2027-01-01T00:00:00.000Z' : '2026-01-01T00:00:00.000Z', sessionId: 's' }
    : null);
  const runner: PromptImageRetentionRunner = {
    promptImageRetentionChunk: vi.fn(async (req: PromptImageChunkRequest) => {
      calls.push(req);
      if (req.ids) {
        const hits = req.ids.filter((id) => eligible.includes(id));
        return chunk({
          payloadCopies: hits.length,
          payloadBytes: hits.length * 100,
          rowsRewritten: req.mode === 'apply' ? hits.length : 0,
          imageKeys: hits.map(String),
          deferredIds: req.ids.filter((id) => deferrable.includes(id)),
          lastId: req.ids[req.ids.length - 1] ?? 0,
          maxId: 0,
          anchor: req.anchorAtOrBelow !== undefined ? anchorFor(req.anchorAtOrBelow) : null,
          done: true,
        });
      }
      const ceiling = req.maxId ?? opts.ceiling ?? 1000;
      const end = Math.min(ceiling, req.startAfterId + 500);
      const inRange = (id: number) => id > req.startAfterId && id <= end;
      const hits = eligible.filter(inRange);
      return chunk({
        payloadCopies: hits.length,
        payloadBytes: hits.length * 100,
        rowsRewritten: req.mode === 'apply' ? hits.length : 0,
        imageKeys: hits.map(String),
        sessionIds: hits.length ? ['s'] : [],
        deferredIds: req.deferIneligible ? deferrable.filter(inRange) : [],
        lastId: end,
        maxId: ceiling,
        anchor: anchorFor(end),
        done: end >= ceiling,
      });
    }),
  };
  return { runner, calls };
}

const fresh = () => ({ cursor: 0, deferred: [] as number[], anchor: null, pending: null }) as {
  cursor: number;
  deferred: number[];
  anchor: { id: number; createdAt: string; sessionId: string } | null;
  pending: { scopeFixedAt: number; maxId: number } | null;
};
const anchorAt = (id: number) => ({ id, createdAt: '2026-01-01T00:00:00.000Z', sessionId: 's' });

describe('scheduled prompt image pass', () => {
  it('nothing qualifies: no backup check, nothing written, but the cursor advances and rows are deferred', async () => {
    const { runner, calls } = tableRunner([], [300, 700]);
    const { controller, ensureVerifiedBackup, hasVerifiedBackupSince } = makeController({ getRunner: () => runner });
    const state = fresh();
    const persist = vi.fn();

    const res = await controller.runScheduled({ retentionDays: 90, state, persist, shouldContinue: () => true });

    expect(res).toMatchObject({ ran: true, payloadCopies: 0 });
    expect(ensureVerifiedBackup).not.toHaveBeenCalled();
    expect(hasVerifiedBackupSince).not.toHaveBeenCalled();
    expect(calls.every((c) => c.mode === 'preview')).toBe(true);
    expect(state).toEqual({ cursor: 1000, deferred: [300, 700], anchor: anchorAt(1000), pending: null });
    expect(persist).toHaveBeenCalled();
  });

  it('something qualifies: records the scope and waits for an ordinary backup, never making one', async () => {
    const { runner, calls } = tableRunner([600], []);
    const hasVerifiedBackupSince = vi.fn(async () => false);
    const { controller, ensureVerifiedBackup } = makeController({ getRunner: () => runner, hasVerifiedBackupSince });
    const state = fresh();

    const res = await controller.runScheduled({ retentionDays: 30, state, persist: () => {}, shouldContinue: () => true });

    expect(res).toMatchObject({ ran: false, reason: 'waiting-for-backup' });
    expect(ensureVerifiedBackup).not.toHaveBeenCalled();
    expect(hasVerifiedBackupSince).toHaveBeenCalledWith(NOW);
    expect(calls.some((c) => c.mode === 'apply')).toBe(false);
    expect(state).toEqual({ cursor: 0, deferred: [], anchor: null, pending: { scopeFixedAt: NOW, maxId: 1000 } });
  });

  it('once a backup taken after the scope exists, applies that scope without previewing again', async () => {
    // 40 and 300 were deferred earlier; 40 now qualifies, 300 still waits.
    // Rows above the pending ceiling (1000) were written later and wait for a later scope.
    const { runner, calls } = tableRunner([40, 600, 1200], [300, 900], { ceiling: 1500 });
    const { controller, hasVerifiedBackupSince } = makeController({ getRunner: () => runner });
    const state = { ...fresh(), cursor: 400, deferred: [40, 300], anchor: anchorAt(400), pending: { scopeFixedAt: NOW - 3600_000, maxId: 1000 } };

    const res = await controller.runScheduled({ retentionDays: 30, state, persist: () => {}, shouldContinue: () => true });

    expect(res).toMatchObject({ ran: true, payloadCopies: 2 });
    expect(hasVerifiedBackupSince).toHaveBeenCalledWith(NOW - 3600_000);
    expect(calls.filter((c) => c.mode === 'preview' && c.anchorAtOrBelow === undefined)).toHaveLength(0);
    const applies = calls.filter((c) => c.mode === 'apply');
    expect(applies[0]).toMatchObject({ ids: [40, 300], deferIneligible: true });
    expect(applies.filter((c) => !c.ids).every((c) => c.maxId === 1000)).toBe(true);
    expect(state.cursor).toBe(1000);
    expect(state.pending).toBeNull();
    expect([...state.deferred].sort((a, b) => a - b)).toEqual([300, 900]);
  });

  it('stops between requests when the policy changes, keeping progress and the pending scope', async () => {
    const base = tableRunner([300, 800], []);
    let applyRequests = 0;
    const runner: PromptImageRetentionRunner = {
      promptImageRetentionChunk: vi.fn(async (req: PromptImageChunkRequest) => {
        const res = await base.runner.promptImageRetentionChunk(req);
        if (req.mode === 'apply' && !req.ids) applyRequests++;
        return res;
      }),
    };
    const { controller } = makeController({ getRunner: () => runner });
    const state = { ...fresh(), pending: { scopeFixedAt: NOW - 1, maxId: 1000 } };
    const persisted: Array<typeof state> = [];

    const res = await controller.runScheduled({
      retentionDays: 30,
      state,
      persist: (s) => persisted.push(JSON.parse(JSON.stringify(s))),
      shouldContinue: () => applyRequests < 1,
    });

    expect(res).toMatchObject({ ran: true, reason: 'policy-changed', payloadCopies: 1 });
    expect(persisted.at(-1)).toMatchObject({ cursor: 500, pending: { maxId: 1000 } });
  });

  it('stops before writing when the policy changes during its preview', async () => {
    const { runner, calls } = tableRunner([300], []);
    const { controller } = makeController({ getRunner: () => runner });
    const state = fresh();
    let checks = 0;
    const res = await controller.runScheduled({ retentionDays: 30, state, persist: () => {}, shouldContinue: () => ++checks < 2 });
    expect(res).toMatchObject({ ran: false, reason: 'policy-changed' });
    expect(calls.some((c) => c.mode === 'apply')).toBe(false);
    expect(state).toEqual(fresh());
  });

  it('writes progress at most every 30s during a walk, and always at the end', async () => {
    // Ceiling 10,000 at 500 ids per request: 20 apply requests.
    const { runner } = tableRunner([300], [], { ceiling: 10_000 });
    let clock = NOW;
    const { controller } = makeController({ getRunner: () => runner, now: () => clock });
    const state = { ...fresh(), pending: { scopeFixedAt: NOW - 1, maxId: 10_000 } };
    const persist = vi.fn(() => {
      clock += 1000; // each write lands one second after the last
    });
    await controller.runScheduled({ retentionDays: 30, state, persist, shouldContinue: () => true });
    // One after the deferred revisit, one at the end; none per request.
    expect(persist.mock.calls.length).toBeLessThanOrEqual(3);
    expect(state.cursor).toBe(10_000);
  });

  it('a scope recorded from cursor 0 applies on the next run rather than being reset', async () => {
    const { runner, calls } = tableRunner([300], []);
    const { controller } = makeController({ getRunner: () => runner });
    const state = { ...fresh(), pending: { scopeFixedAt: NOW - 1, maxId: 1000 } };
    const res = await controller.runScheduled({ retentionDays: 30, state, persist: () => {}, shouldContinue: () => true });
    expect(res).toMatchObject({ ran: true, payloadCopies: 1, reset: false });
    expect(calls.some((c) => c.mode === 'preview')).toBe(false);
    expect(state.pending).toBeNull();
  });

  it('starts over when the row at the saved cursor is not the row saved with it (restored database)', async () => {
    const { runner, calls } = tableRunner([], [], { restored: true });
    const { controller } = makeController({ getRunner: () => runner });
    const state = { ...fresh(), cursor: 400, deferred: [12], anchor: anchorAt(400), pending: { scopeFixedAt: NOW - 1, maxId: 900 } };

    const res = await controller.runScheduled({ retentionDays: 30, state, persist: () => {}, shouldContinue: () => true });

    expect(res).toMatchObject({ ran: true, reset: true });
    const firstRange = calls.find((c) => !c.ids);
    expect(firstRange?.startAfterId).toBe(0);
    expect(state.pending).toBeNull();
    expect(state.deferred).toEqual([]);
  });
});

describe('verified backup gate', () => {
  const stamp = (ms: number) => new Date(ms).toISOString().replace(/[:.]/g, '-');

  it('reuses a verified backup taken after the scope was fixed', async () => {
    const { ensureVerifiedBackupWith } = await import('../promptImageRetentionController');
    const createBackup = vi.fn(async () => ({ success: true }));
    const res = await ensureVerifiedBackupWith(
      {
        createBackup,
        getBackupStatus: async () => ({ currentBackup: { timestamp: stamp(NOW + 1000), verified: true } }),
      },
      NOW,
    );
    expect(res).toEqual({ ok: true });
    expect(createBackup).not.toHaveBeenCalled();
  });

  it('makes a new backup when the newest predates the scope, however recent it is', async () => {
    // A session imported with old dates after this backup would not be in it.
    const { ensureVerifiedBackupWith } = await import('../promptImageRetentionController');
    let current = { timestamp: stamp(NOW - 5 * 60 * 1000), verified: true };
    const createBackup = vi.fn(async () => {
      current = { timestamp: stamp(NOW + 2000), verified: true };
      return { success: true };
    });
    const res = await ensureVerifiedBackupWith({ createBackup, getBackupStatus: async () => ({ currentBackup: current }) }, NOW);
    expect(res).toEqual({ ok: true });
    expect(createBackup).toHaveBeenCalledTimes(1);
  });

  it('scheduled check reads status only: covered once the newest verified backup postdates the scope', async () => {
    const { hasVerifiedBackupSinceWith } = await import('../promptImageRetentionController');
    const status = (ms: number, verified = true) => async () => ({ currentBackup: { timestamp: stamp(ms), verified } });
    expect(await hasVerifiedBackupSinceWith(status(NOW + 1), NOW)).toBe(true);
    expect(await hasVerifiedBackupSinceWith(status(NOW - 1), NOW)).toBe(false);
    expect(await hasVerifiedBackupSinceWith(status(NOW + 1, false), NOW)).toBe(false);
    expect(await hasVerifiedBackupSinceWith(async () => null, NOW)).toBe(false);
  });

  it('fails when the new backup was not kept, failed, or cannot be read back', async () => {
    const { ensureVerifiedBackupWith } = await import('../promptImageRetentionController');
    // createBackup reports success even when rotation discards the new copy.
    const discarded = await ensureVerifiedBackupWith(
      {
        createBackup: async () => ({ success: true }),
        getBackupStatus: async () => ({ currentBackup: { timestamp: stamp(NOW - 1), verified: true } }),
      },
      NOW,
    );
    expect(discarded.ok).toBe(false);
    const failed = await ensureVerifiedBackupWith(
      { createBackup: async () => ({ success: false, error: 'Verification failed: malformed' }), getBackupStatus: async () => null },
      NOW,
    );
    expect(failed).toEqual({ ok: false, error: 'Verification failed: malformed' });
    const noStatus = await ensureVerifiedBackupWith({ createBackup: async () => ({ success: true }), getBackupStatus: async () => null }, NOW);
    expect(noStatus.ok).toBe(false);
  });
});
