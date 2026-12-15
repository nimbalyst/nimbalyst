// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  acceptAgentEditForWikiPage,
  keepDraftForFollowedAgentEdit,
  type WikiAgentEditDeps,
} from '../acceptAgentEditForWikiPage';

const BASELINE = '# Page\n\nOriginal.\n';
const AGENT = '# Page\n\nOriginal.\n\nAgent paragraph.\n';
const TYPED = '# Page\n\nOriginal. Typed by the person.\n';

function makeDeps() {
  const calls: string[] = [];
  const deps = {
    resolveDiff: vi.fn(async () => { calls.push('resolveDiff'); }),
    clearPendingTag: vi.fn(() => { calls.push('clearPendingTag'); }),
    applyDiskContent: vi.fn(() => { calls.push('applyDiskContent'); }),
    snapshotUnsaved: vi.fn(async () => { calls.push('snapshotUnsaved'); }),
    keepBufferDirty: vi.fn(() => { calls.push('keepBufferDirty'); }),
    showConflict: vi.fn(() => { calls.push('showConflict'); }),
    warn: vi.fn(() => { calls.push('warn'); }),
    readBuffer: vi.fn((): string | null => null),
  };
  return { deps: deps as typeof deps & WikiAgentEditDeps, calls };
}

describe('acceptAgentEditForWikiPage', () => {
  it('keeps typing that lands while the acceptance is still resolving', async () => {
    const { deps } = makeDeps();
    let live: string = BASELINE;
    deps.readBuffer.mockImplementation(() => live);
    let finishResolve!: () => void;
    deps.resolveDiff.mockImplementationOnce(() => new Promise<void>((res) => { finishResolve = res; }));
    const done = acceptAgentEditForWikiPage(
      { isDirty: false, buffer: BASELINE, savedBaseline: BASELINE, agentContent: AGENT },
      deps,
    );
    await Promise.resolve();
    live = TYPED;
    finishResolve();
    await done;
    expect(deps.applyDiskContent).not.toHaveBeenCalled();
    expect(deps.snapshotUnsaved).toHaveBeenCalledWith(TYPED);
    expect(deps.keepBufferDirty).toHaveBeenCalled();
    expect(deps.showConflict).toHaveBeenCalledWith(AGENT);
  });

  it('keeps unsaved typing instead of replacing it with the agent edit', async () => {
    const { deps } = makeDeps();
    await acceptAgentEditForWikiPage(
      { isDirty: true, buffer: TYPED, savedBaseline: BASELINE, agentContent: AGENT },
      deps,
    );
    expect(deps.applyDiskContent).not.toHaveBeenCalled();
    expect(deps.showConflict).toHaveBeenCalledWith(AGENT);
  });

  it('snapshots the typed buffer before accepting, and re-marks the tab dirty after resolving', async () => {
    const { deps, calls } = makeDeps();
    const plan = await acceptAgentEditForWikiPage(
      { isDirty: true, buffer: TYPED, savedBaseline: BASELINE, agentContent: AGENT },
      deps,
    );
    expect(plan).toEqual({ kind: 'keep-buffer', unsavedContent: TYPED, agentContent: AGENT });
    expect(deps.snapshotUnsaved).toHaveBeenCalledWith(TYPED);
    expect(calls).toEqual([
      'warn', 'snapshotUnsaved', 'resolveDiff', 'clearPendingTag', 'keepBufferDirty', 'showConflict',
    ]);
  });

  it('retries the snapshot once after a failure', async () => {
    const { deps } = makeDeps();
    deps.snapshotUnsaved.mockRejectedValueOnce(new Error('db busy'));
    await acceptAgentEditForWikiPage(
      { isDirty: true, buffer: TYPED, savedBaseline: BASELINE, agentContent: AGENT },
      deps,
    );
    expect(deps.snapshotUnsaved.mock.calls).toEqual([[TYPED], [TYPED]]);
  });

  it('still keeps the buffer when the snapshot fails twice', async () => {
    const { deps } = makeDeps();
    deps.snapshotUnsaved.mockRejectedValue(new Error('db down'));
    await acceptAgentEditForWikiPage(
      { isDirty: true, buffer: TYPED, savedBaseline: BASELINE, agentContent: AGENT },
      deps,
    );
    expect(deps.applyDiskContent).not.toHaveBeenCalled();
    expect(deps.keepBufferDirty).toHaveBeenCalled();
    expect(deps.showConflict).toHaveBeenCalledWith(AGENT);
  });

  it('leaves the buffer untouched and raises nothing when accepting fails', async () => {
    const { deps } = makeDeps();
    deps.resolveDiff.mockRejectedValueOnce(new Error('write refused'));
    await expect(acceptAgentEditForWikiPage(
      { isDirty: true, buffer: TYPED, savedBaseline: BASELINE, agentContent: AGENT },
      deps,
    )).rejects.toThrow('write refused');
    expect(deps.snapshotUnsaved).toHaveBeenCalledWith(TYPED);
    expect(deps.applyDiskContent).not.toHaveBeenCalled();
  });

  it('applies the agent edit exactly as before when the buffer is clean', async () => {
    const { deps, calls } = makeDeps();
    const plan = await acceptAgentEditForWikiPage(
      { isDirty: false, buffer: BASELINE, savedBaseline: BASELINE, agentContent: AGENT },
      deps,
    );
    expect(plan).toEqual({ kind: 'apply' });
    expect(calls).toEqual(['resolveDiff', 'clearPendingTag', 'applyDiskContent']);
    expect(deps.applyDiskContent).toHaveBeenCalledWith(AGENT);
  });

  it.each([
    ['the dirty flag is set but the typing was undone', BASELINE],
    ['the buffer already equals the agent content', AGENT],
    ['the buffer cannot be read', null],
  ])('applies the agent edit when %s', async (_label, buffer) => {
    const { deps } = makeDeps();
    const plan = await acceptAgentEditForWikiPage(
      { isDirty: true, buffer, savedBaseline: BASELINE, agentContent: AGENT },
      deps,
    );
    expect(plan.kind).toBe('apply');
    expect(deps.snapshotUnsaved).not.toHaveBeenCalled();
    expect(deps.applyDiskContent).toHaveBeenCalledWith(AGENT);
  });
});

describe('keepDraftForFollowedAgentEdit', () => {
  it('copies the typing before the conflict notice offers Reload', async () => {
    const { deps, calls } = makeDeps();
    await keepDraftForFollowedAgentEdit({ buffer: TYPED, savedBaseline: BASELINE, agentContent: AGENT }, deps);
    expect(deps.snapshotUnsaved).toHaveBeenCalledWith(TYPED);
    expect(calls.filter((c) => c !== 'warn')).toEqual(['snapshotUnsaved', 'showConflict']);
    expect(deps.showConflict).toHaveBeenCalledWith(AGENT);
  });

  it('still raises the notice when the snapshot fails twice', async () => {
    const { deps } = makeDeps();
    deps.snapshotUnsaved.mockRejectedValue(new Error('history db busy'));
    await keepDraftForFollowedAgentEdit({ buffer: TYPED, savedBaseline: BASELINE, agentContent: AGENT }, deps);
    expect(deps.snapshotUnsaved).toHaveBeenCalledTimes(2);
    expect(deps.showConflict).toHaveBeenCalledWith(AGENT);
  });

  it('takes no copy when the buffer holds nothing unsaved', async () => {
    const { deps } = makeDeps();
    await keepDraftForFollowedAgentEdit({ buffer: BASELINE, savedBaseline: BASELINE, agentContent: AGENT }, deps);
    expect(deps.snapshotUnsaved).not.toHaveBeenCalled();
    expect(deps.showConflict).toHaveBeenCalledWith(AGENT);
  });
});
