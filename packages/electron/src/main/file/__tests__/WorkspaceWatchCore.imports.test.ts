// @vitest-environment node
// The watch core must stay importable outside the main process (#2049): no
// logger, electron, store or main-only bus module in its import closure.
import { expect, it, vi } from 'vitest';

const { forbidden } = vi.hoisted(() => ({
  forbidden: (name: string) => () => { throw new Error(`WorkspaceWatchCore imported ${name}`); },
}));
vi.mock('electron', forbidden('electron'));
vi.mock('electron-log/main', forbidden('electron-log/main'));
vi.mock('../../utils/logger', forbidden('utils/logger'));
vi.mock('../../utils/store', forbidden('utils/store'));
vi.mock('../../utils/workspaceDetection', forbidden('utils/workspaceDetection'));
vi.mock('../WorkspaceEventDelivery', forbidden('WorkspaceEventDelivery'));
vi.mock('../WorkspaceEventBus', forbidden('WorkspaceEventBus'));

it('PM1-11: imports without any main-only module', async () => {
  const core = await import('../WorkspaceWatchCore');
  expect(core.WorkspaceWatchCore).toBeTypeOf('function');
});
