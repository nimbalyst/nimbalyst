// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../../../dialogs/requestConfirmation', () => ({ requestConfirmation: vi.fn() }));

import { requestConfirmation } from '../../../../dialogs/requestConfirmation';
import { StoragePanel } from '../StoragePanel';

type Handler = (...args: unknown[]) => unknown;

const confirmMock = vi.mocked(requestConfirmation);
let invoke: ReturnType<typeof vi.fn>;

function installIpc(handlers: Record<string, Handler>) {
  invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    const h = handlers[channel];
    if (!h) throw new Error(`Error invoking remote method '${channel}': Error: No handler registered for '${channel}'`);
    return h(...args);
  });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { invoke } });
}

function maintenance(overrides: Record<string, unknown> = {}) {
  let settings: Record<string, unknown> = { backupCopiesKept: 2, backupIntervalHours: 12, promptImageRetentionDays: 0, ...overrides };
  return {
    'database:maintenance:get': () => ({ success: true, settings }),
    'database:maintenance:set': (patch: unknown) => {
      settings = { ...settings, ...(patch as object) };
      return { success: true, settings };
    },
  };
}

function callsTo(channel: string) {
  return invoke.mock.calls.filter((c) => c[0] === channel);
}

describe('StoragePanel', () => {
  beforeEach(() => confirmMock.mockReset());
  afterEach(() => {
    cleanup();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('does not turn on automatic image cleanup when the user declines consent', async () => {
    installIpc(maintenance());
    confirmMock.mockResolvedValue(false);
    render(<StoragePanel />);
    const select = await screen.findByLabelText('Keep prompt images');
    await waitFor(() => expect((select as HTMLSelectElement).disabled).toBe(false));

    fireEvent.change(select, { target: { value: '30' } });

    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(callsTo('database:maintenance:set')).toHaveLength(0);
    expect((select as HTMLSelectElement).value).toBe('0');
  });

  it('saves the policy only after consent, and turning it off needs none', async () => {
    installIpc(maintenance());
    confirmMock.mockResolvedValue(true);
    render(<StoragePanel />);
    const select = (await screen.findByLabelText('Keep prompt images')) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));

    fireEvent.change(select, { target: { value: '90' } });
    await waitFor(() => expect(select.value).toBe('90'));
    expect(callsTo('database:maintenance:set')).toEqual([['database:maintenance:set', { promptImageRetentionDays: 90 }]]);

    confirmMock.mockClear();
    fireEvent.change(select, { target: { value: '0' } });
    await waitFor(() => expect(select.value).toBe('0'));
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('disables the policy when the main process predates promptImageRetentionDays', async () => {
    installIpc(maintenance({ promptImageRetentionDays: undefined }));
    render(<StoragePanel />);
    await screen.findByText(/not available in this version of the database service/);
    expect((screen.getByLabelText('Keep prompt images') as HTMLSelectElement).disabled).toBe(true);
  });

  it('runs a one-time cleanup bound to the confirmed preview, without changing the policy', async () => {
    installIpc({
      ...maintenance(),
      'database:promptImageRetention:preview': () => ({ success: true, imageCount: 3, payloadCopies: 5, payloadBytes: 3 * 1024 * 1024, previewId: 'p-1' }),
      'database:promptImageRetention:run': () => ({ success: true, imageCount: 2, payloadCopies: 4, payloadBytes: 2 * 1024 * 1024 }),
    });
    confirmMock.mockResolvedValue(true);
    render(<StoragePanel />);
    fireEvent.change(await screen.findByLabelText('Images older than'), { target: { value: '180' } });
    fireEvent.click(screen.getByRole('button', { name: 'Estimate' }));

    const preview = await screen.findByTestId('cleanup-preview');
    // Distinct pictures and stored copies are reported separately.
    expect(preview.textContent).toContain('3 images (5 saved copies)');
    expect(preview.textContent).toContain('3.0 MB');
    expect(callsTo('database:promptImageRetention:preview')[0][1]).toEqual({ retentionDays: 180 });

    fireEvent.click(screen.getByRole('button', { name: 'Remove 3 images' }));
    const result = await screen.findByTestId('cleanup-result');
    expect(callsTo('database:promptImageRetention:run')).toEqual([['database:promptImageRetention:run', { previewId: 'p-1' }]]);
    // The actual count is reported, and the drift from the estimate is named.
    expect(result.textContent).toContain('Removed 2 images (4 saved copies)');
    expect(result.textContent).toContain('The estimate was 3 images');
    expect(callsTo('database:maintenance:set')).toHaveLength(0);
    // The preview is spent; another removal needs a fresh estimate.
    expect(screen.queryByRole('button', { name: /^Remove / })).toBeNull();
  });

  it('removes nothing when the cleanup confirmation is declined', async () => {
    installIpc({
      ...maintenance(),
      'database:promptImageRetention:preview': () => ({ success: true, imageCount: 1, payloadBytes: 10, previewId: 'p-1' }),
      'database:promptImageRetention:run': () => ({ success: true, imageCount: 1, payloadBytes: 10 }),
    });
    confirmMock.mockResolvedValue(false);
    render(<StoragePanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Estimate' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove 1 image' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(callsTo('database:promptImageRetention:run')).toHaveLength(0);
  });

  it('discards a preview that resolves after the age was changed', async () => {
    let resolvePreview: (v: unknown) => void = () => {};
    installIpc({
      ...maintenance(),
      'database:promptImageRetention:preview': () => new Promise((r) => { resolvePreview = r; }),
    });
    render(<StoragePanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Estimate' }));
    await waitFor(() => expect(callsTo('database:promptImageRetention:preview')).toHaveLength(1));
    fireEvent.change(screen.getByLabelText('Images older than'), { target: { value: '30' } });
    resolvePreview({ success: true, imageCount: 5, payloadBytes: 50, previewId: 'old' });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('cleanup-preview')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Remove / })).toBeNull();
  });

  it('asks for a new estimate when the run rejects a stale preview', async () => {
    installIpc({
      ...maintenance(),
      'database:promptImageRetention:preview': () => ({ success: true, imageCount: 2, payloadBytes: 20, previewId: 'p-1' }),
      'database:promptImageRetention:run': () => ({ success: false, error: 'preview expired' }),
    });
    confirmMock.mockResolvedValue(true);
    render(<StoragePanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Estimate' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove 2 images' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Nothing was removed: preview expired');
    expect(alert.textContent).toContain('Estimate again');
    expect(screen.queryByRole('button', { name: /^Remove / })).toBeNull();
  });

  it('shows limits instead of failures when the backend has no maintenance handlers', async () => {
    installIpc({});
    render(<StoragePanel />);
    await screen.findByTestId('storage-unsupported');
    fireEvent.click(screen.getByRole('button', { name: 'Estimate' }));
    await screen.findByTestId('cleanup-unsupported');
    confirmMock.mockResolvedValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Compact database' }));
    await screen.findByTestId('compact-unsupported');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('treats an explicit unsupported response like a missing handler', async () => {
    installIpc({
      ...maintenance(),
      'database:promptImageRetention:preview': () => ({ success: false, unsupported: true, error: 'Image cleanup needs SQLite.' }),
    });
    render(<StoragePanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Estimate' }));
    expect((await screen.findByTestId('cleanup-unsupported')).textContent).toBe('Image cleanup needs SQLite.');
  });

  it('compacts only after confirmation and reports the measured change', async () => {
    installIpc({
      ...maintenance(),
      'database:vacuum': () => ({
        success: true,
        result: { durationMs: 1500, freelistPagesBefore: 10, bytesReclaimed: 5 * 1024 * 1024, diskBytesReclaimed: 4 * 1024 * 1024 },
      }),
    });
    confirmMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(<StoragePanel />);
    const button = await screen.findByRole('button', { name: 'Compact database' });
    fireEvent.click(button);
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(callsTo('database:vacuum')).toHaveLength(0);

    fireEvent.click(button);
    const result = await screen.findByTestId('compact-result');
    expect(callsTo('database:vacuum')).toHaveLength(1);
    // Page-count change and measured disk change are reported separately.
    expect(result.textContent).toContain('5.0 MB of free space was removed');
    expect(result.textContent).toContain('now take 4.0 MB less');
  });

  it.each([
    [0, 'take the same space as before'],
    [-2 * 1024 * 1024, 'take 2.0 MB more for now'],
    [null, 'Disk usage was not measured'],
    [undefined, 'Disk usage was not measured'],
  ])('reports a measured disk change of %s accurately', async (diskBytesReclaimed, expected) => {
    installIpc({
      ...maintenance(),
      'database:vacuum': () => ({
        success: true,
        result: { durationMs: 10, freelistPagesBefore: 0, bytesReclaimed: 1024 * 1024, diskBytesReclaimed },
      }),
    });
    confirmMock.mockResolvedValue(true);
    render(<StoragePanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Compact database' }));
    const text = (await screen.findByTestId('compact-result')).textContent ?? '';
    expect(text).toContain(expected);
    expect(text).not.toContain(' less.');
  });

  it.each([
    [true, 'could not be fully merged yet', 'final size'],
    [false, 'fully merged, so this is the final size', 'could not be fully merged'],
    [null, 'catch up when SQLite next merges', 'final size'],
  ])('distinguishes a WAL checkpoint pending=%s from a completed one', async (walCheckpointPending, expected, absent) => {
    installIpc({
      ...maintenance(),
      'database:vacuum': () => ({
        success: true,
        result: { durationMs: 10, freelistPagesBefore: 0, bytesReclaimed: 1024, diskBytesReclaimed: 512, walCheckpointPending },
      }),
    });
    confirmMock.mockResolvedValue(true);
    render(<StoragePanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Compact database' }));
    const text = (await screen.findByTestId('compact-result')).textContent ?? '';
    expect(text).toContain(expected);
    expect(text).not.toContain(absent);
  });

  it('keeps the previous backup count and shows the error when saving fails', async () => {
    installIpc({
      ...maintenance(),
      'database:maintenance:set': () => ({ success: false, error: 'disk full' }),
    });
    render(<StoragePanel />);
    const select = (await screen.findByLabelText('Backup copies kept')) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    fireEvent.change(select, { target: { value: '1' } });
    expect((await screen.findByRole('alert')).textContent).toContain('disk full');
    expect(select.value).toBe('2');
  });
});
