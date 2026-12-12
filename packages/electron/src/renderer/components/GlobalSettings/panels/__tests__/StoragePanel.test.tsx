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
  let settings: Record<string, unknown> = { backupCopiesKept: 2, backupIntervalHours: 12, toolOutputRetentionDays: 30, promptImageRetentionDays: 0, ...overrides };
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

  it('defaults the one-time cleanup to tool outputs older than 7 days and runs only the confirmed preview', async () => {
    installIpc({
      ...maintenance(),
      'database:promptImageRetention:preview': () => ({
        success: true, category: 'toolOutputs', matchingRows: 1200, imageCount: 40, payloadCopies: 55,
        payloadBytes: 2 * 1e9, previewId: 't-1',
      }),
      // The real apply contract reports rowsRewritten, never matchingRows.
      'database:promptImageRetention:run': () => ({
        success: true, category: 'toolOutputs', rowsRewritten: 1100, imageCount: 38, payloadCopies: 50,
        payloadBytes: 1e9,
      }),
    });
    confirmMock.mockResolvedValue(true);
    render(<StoragePanel />);
    // The selected category and age are visible before anything is estimated.
    expect(((await screen.findByTestId('storage-cleanup-category-toolOutputs')).querySelector('input') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('storage-cleanup-age') as HTMLSelectElement).value).toBe('7');
    fireEvent.click(screen.getByTestId('storage-cleanup-estimate'));

    const preview = await screen.findByTestId('storage-cleanup-preview');
    expect(callsTo('database:promptImageRetention:preview')[0][1]).toEqual({ retentionDays: 7, category: 'toolOutputs' });
    expect(preview.textContent).toContain('Frees 2.00 GB');
    expect(preview.textContent).toContain('1,200 tool results older than 7 days, including 40 images');

    fireEvent.click(screen.getByTestId('storage-cleanup-run'));
    const result = await screen.findByTestId('storage-cleanup-result');
    expect(result.textContent).toContain('Freed 1.00 GB from 1,100 tool results older than 7 days, including 38 images.');
    expect(result.textContent).toContain('The estimate was 2.00 GB from 1,200 tool results older than 7 days, including 40 images');
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(confirmMock.mock.calls[0][0].title).toBe('Remove tool output older than 7 days?');
    expect(callsTo('database:promptImageRetention:run')).toEqual([['database:promptImageRetention:run', { previewId: 't-1' }]]);
    expect(callsTo('database:maintenance:set')).toHaveLength(0);
  });

  it.each(['toolOutputs', 'toolMetadata', 'outputImages'] as const)(
    'refuses a %s preview from a main process that answers without the category',
    async (category) => {
      installIpc({
        ...maintenance(),
        // What a main process without categories returns: a prompt image preview.
        'database:promptImageRetention:preview': () => ({ success: true, imageCount: 4, payloadBytes: 4000, previewId: 'legacy' }),
        'database:promptImageRetention:run': () => ({ success: true, imageCount: 4, payloadBytes: 4000 }),
      });
      render(<StoragePanel />);
      fireEvent.click(await screen.findByTestId(`storage-cleanup-category-${category}`));
      fireEvent.click(screen.getByTestId('storage-cleanup-estimate'));
      expect((await screen.findByTestId('storage-cleanup-error')).textContent).toContain('cannot estimate');
      expect(screen.queryByTestId('storage-cleanup-preview')).toBeNull();
      expect(screen.queryByTestId('storage-cleanup-run')).toBeNull();
      expect(callsTo('database:promptImageRetention:run')).toHaveLength(0);
    },
  );

  it('estimates and removes tool metadata by message count, separate from tool outputs', async () => {
    installIpc({
      ...maintenance(),
      'database:promptImageRetention:preview': () => ({
        success: true, category: 'toolMetadata', matchingRows: 185, imageCount: 0, payloadBytes: 6.54e6, previewId: 'm-1',
      }),
      // Every eligible row was skipped (changed since the estimate): nothing rewritten.
      'database:promptImageRetention:run': () => ({
        success: true, category: 'toolMetadata', rowsRewritten: 0, imageCount: 0, payloadBytes: 0,
      }),
    });
    confirmMock.mockResolvedValue(true);
    render(<StoragePanel />);
    fireEvent.click(await screen.findByTestId('storage-cleanup-category-toolMetadata'));
    expect(screen.getByTestId('storage-cleanup-category-toolMetadata').textContent).toContain('Saved lists of available tools, and verified duplicate copies of tool call inputs');
    expect(screen.getByTestId('storage-cleanup-scope').textContent).toContain('tools actually called, their arguments, commands, paths, edits, and status stay available');
    fireEvent.click(screen.getByTestId('storage-cleanup-estimate'));
    const preview = await screen.findByTestId('storage-cleanup-preview');
    expect(callsTo('database:promptImageRetention:preview')[0][1]).toEqual({ retentionDays: 7, category: 'toolMetadata' });
    expect(preview.textContent).toContain('Frees 6.5 MB');
    expect(preview.textContent).toContain('185 messages older than 7 days');
    expect(preview.textContent).not.toContain('image');

    fireEvent.click(screen.getByTestId('storage-cleanup-run'));
    const result = await screen.findByTestId('storage-cleanup-result');
    expect(result.textContent).toContain('Freed 0 B from 0 messages older than 7 days.');
    expect(result.textContent).toContain('The estimate was 6.5 MB from 185 messages older than 7 days');
    expect(confirmMock.mock.calls[0][0]).toMatchObject({ title: 'Remove tool metadata older than 7 days?', confirmLabel: 'Remove tool metadata' });
    expect(callsTo('database:promptImageRetention:run')).toEqual([['database:promptImageRetention:run', { previewId: 'm-1' }]]);
    expect(callsTo('database:maintenance:set')).toHaveLength(0);
  });

  it('names skipped rows even when the freed bytes match the estimate', async () => {
    installIpc({
      ...maintenance(),
      'database:promptImageRetention:preview': () => ({ success: true, category: 'toolOutputs', matchingRows: 10, imageCount: 0, payloadBytes: 4000, previewId: 's' }),
      'database:promptImageRetention:run': () => ({ success: true, category: 'toolOutputs', rowsRewritten: 7, imageCount: 0, payloadBytes: 4000 }),
    });
    confirmMock.mockResolvedValue(true);
    render(<StoragePanel />);
    fireEvent.click(await screen.findByTestId('storage-cleanup-estimate'));
    fireEvent.click(await screen.findByTestId('storage-cleanup-run'));
    const text = (await screen.findByTestId('storage-cleanup-result')).textContent ?? '';
    expect(text).toContain('Freed 4.0 KB from 7 tool results older than 7 days.');
    expect(text).toContain('The estimate was 4.0 KB from 10 tool results');
  });

  it('refuses a preview whose category differs from the one requested', async () => {
    installIpc({
      ...maintenance(),
      'database:promptImageRetention:preview': () => ({ success: true, category: 'outputImages', imageCount: 4, payloadBytes: 4000, previewId: 'x' }),
    });
    render(<StoragePanel />);
    fireEvent.click(await screen.findByTestId('storage-cleanup-category-promptImages'));
    fireEvent.click(screen.getByTestId('storage-cleanup-estimate'));
    await screen.findByTestId('storage-cleanup-error');
    expect(screen.queryByTestId('storage-cleanup-run')).toBeNull();
  });

  it('shows one category at a time and discloses the tool output overlap', async () => {
    installIpc({
      ...maintenance(),
      'database:promptImageRetention:preview': (opts: unknown) => {
        const { category } = opts as { category: string };
        return { success: true, category, matchingRows: 3, imageCount: 3, payloadBytes: 3 * 1e6, previewId: category };
      },
    });
    render(<StoragePanel />);
    expect((await screen.findByTestId('storage-cleanup-overlap')).textContent).toContain('overlaps with Output images');
    fireEvent.click(screen.getByTestId('storage-cleanup-estimate'));
    await screen.findByTestId('storage-cleanup-preview');
    // Switching category drops the other category's estimate instead of adding to it.
    fireEvent.click(screen.getByTestId('storage-cleanup-category-outputImages'));
    expect(screen.queryByTestId('storage-cleanup-preview')).toBeNull();
    // Only supported copies in eligible messages are removed; the copy must not promise more.
    expect(screen.getByTestId('storage-cleanup-scope').textContent).not.toMatch(/every saved copy/i);
    fireEvent.change(screen.getByTestId('storage-cleanup-age'), { target: { value: '7' } });
    fireEvent.click(screen.getByTestId('storage-cleanup-estimate'));
    const preview = await screen.findByTestId('storage-cleanup-preview');
    expect(callsTo('database:promptImageRetention:preview')[1][1]).toEqual({ retentionDays: 7, category: 'outputImages' });
    expect(preview.textContent).toContain('3 images in 3 messages older than 7 days');
    expect(screen.getAllByTestId('storage-cleanup-preview')).toHaveLength(1);
  });

  it('shows the database size and refreshes it after a cleanup and a compaction', async () => {
    let databaseBytes = 11 * 1e9;
    let reusableBytes = 0;
    installIpc({
      ...maintenance(),
      'database:storageSummary': () => ({ success: true, databaseBytes, reusableBytes }),
      'database:promptImageRetention:preview': () => ({ success: true, category: 'toolOutputs', matchingRows: 9, imageCount: 0, payloadBytes: 2 * 1e9, previewId: 't' }),
      'database:promptImageRetention:run': () => {
        reusableBytes = 2 * 1e9;
        return { success: true, category: 'toolOutputs', rowsRewritten: 9, imageCount: 0, payloadBytes: 2 * 1e9 };
      },
      'database:vacuum': () => {
        databaseBytes = 9 * 1e9;
        reusableBytes = 0;
        return { success: true, result: { durationMs: 10, freelistPagesBefore: 1, bytesReclaimed: 2 * 1e9, diskBytesReclaimed: 2 * 1e9 } };
      },
    });
    confirmMock.mockResolvedValue(true);
    render(<StoragePanel />);
    expect((await screen.findByTestId('storage-summary-database')).textContent).toBe('11.00 GB');
    expect(screen.getByTestId('storage-summary-reusable').textContent).toBe('0 B');

    fireEvent.click(screen.getByTestId('storage-cleanup-estimate'));
    fireEvent.click(await screen.findByTestId('storage-cleanup-run'));
    await waitFor(() => expect(screen.getByTestId('storage-summary-reusable').textContent).toBe('2.00 GB'));

    fireEvent.click(screen.getByTestId('storage-compact'));
    await waitFor(() => expect(screen.getByTestId('storage-summary-database').textContent).toBe('9.00 GB'));
    expect(screen.getByTestId('storage-summary-reusable').textContent).toBe('0 B');
    expect(callsTo('database:storageSummary')).toHaveLength(3);
  });

  it.each([
    ['no handler', undefined],
    ['unsupported', () => ({ success: false, unsupported: true })],
    ['malformed', () => ({ success: true, databaseBytes: 'big' })],
  ])('hides the database size when the summary is %s', async (_label, handler) => {
    installIpc({ ...maintenance(), ...(handler ? { 'database:storageSummary': handler } : {}) });
    render(<StoragePanel />);
    await screen.findByTestId('storage-cleanup-estimate');
    await waitFor(() => expect(callsTo('database:storageSummary')).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('storage-summary')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the saved tool output policy and confirms before shortening it', async () => {
    installIpc(maintenance({ toolOutputRetentionDays: 30 }));
    confirmMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(<StoragePanel />);
    const select = (await screen.findByTestId('storage-auto-tool-output')) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(select.value).toBe('30');

    // Lengthening keeps more data: no confirmation.
    fireEvent.change(select, { target: { value: '90' } });
    await waitFor(() => expect(select.value).toBe('90'));
    expect(confirmMock).not.toHaveBeenCalled();

    // Shortening is declined, then accepted.
    fireEvent.change(select, { target: { value: '30' } });
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(select.value).toBe('90');
    fireEvent.change(select, { target: { value: '30' } });
    await waitFor(() => expect(select.value).toBe('30'));
    expect(callsTo('database:maintenance:set').map((c) => c[1])).toEqual([
      { toolOutputRetentionDays: 90 },
      { toolOutputRetentionDays: 30 },
    ]);
  });

  it('keeps an off or unlisted tool output policy and never sends it with other settings', async () => {
    installIpc(maintenance({ toolOutputRetentionDays: 45 }));
    render(<StoragePanel />);
    const select = (await screen.findByTestId('storage-auto-tool-output')) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(select.value).toBe('45');
    fireEvent.change(screen.getByLabelText('Backup copies kept'), { target: { value: '1' } });
    await waitFor(() => expect(callsTo('database:maintenance:set')).toHaveLength(1));
    expect(callsTo('database:maintenance:set')[0][1]).toEqual({ backupCopiesKept: 1 });
    expect(select.value).toBe('45');

    // Turning it off removes nothing, so it needs no confirmation.
    fireEvent.change(select, { target: { value: '0' } });
    await waitFor(() => expect(select.value).toBe('0'));
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('offers 7 and 14 days for tool output, confirms 30 to 7, and keeps prompt images to their own choices', async () => {
    installIpc(maintenance({ toolOutputRetentionDays: 30 }));
    confirmMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(<StoragePanel />);
    const select = (await screen.findByTestId('storage-auto-tool-output')) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['0', '7', '14', '30', '90', '180']);
    const prompt = screen.getByTestId('storage-auto-prompt-images') as HTMLSelectElement;
    expect(Array.from(prompt.options).map((o) => o.value)).toEqual(['0', '30', '90', '180']);

    fireEvent.change(select, { target: { value: '7' } });
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(confirmMock.mock.calls[0][0].title).toBe('Remove tool output after 7 days?');
    expect(callsTo('database:maintenance:set')).toHaveLength(0);
    expect(select.value).toBe('30');

    fireEvent.change(select, { target: { value: '7' } });
    await waitFor(() => expect(select.value).toBe('7'));
    expect(callsTo('database:maintenance:set').map((c) => c[1])).toEqual([{ toolOutputRetentionDays: 7 }]);
  });

  it('disables the tool output policy when the main process does not report it', async () => {
    installIpc(maintenance({ toolOutputRetentionDays: undefined }));
    render(<StoragePanel />);
    await screen.findByTestId('storage-auto-unavailable');
    expect((screen.getByTestId('storage-auto-tool-output') as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByLabelText('Keep prompt images') as HTMLSelectElement).disabled).toBe(false);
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
    await screen.findByTestId('storage-auto-unavailable');
    expect((screen.getByLabelText('Keep prompt images') as HTMLSelectElement).disabled).toBe(true);
  });

  it('runs a one-time cleanup bound to the confirmed preview, without changing the policy', async () => {
    installIpc({
      ...maintenance(),
      'database:promptImageRetention:preview': () => ({ success: true, imageCount: 3, payloadCopies: 5, payloadBytes: 3 * 1e6, previewId: 'p-1' }),
      'database:promptImageRetention:run': () => ({ success: true, imageCount: 2, payloadCopies: 4, payloadBytes: 2 * 1e6 }),
    });
    confirmMock.mockResolvedValue(true);
    render(<StoragePanel />);
    fireEvent.click(await screen.findByLabelText(/Prompt images/));
    fireEvent.change(screen.getByLabelText('Older than'), { target: { value: '180' } });
    fireEvent.click(screen.getByRole('button', { name: 'Estimate' }));

    const preview = await screen.findByTestId('storage-cleanup-preview');
    // Distinct pictures and stored copies are reported separately.
    expect(preview.textContent).toContain('3 images (5 saved copies)');
    expect(preview.textContent).toContain('Frees 3.0 MB');
    expect(callsTo('database:promptImageRetention:preview')[0][1]).toEqual({ retentionDays: 180, category: 'promptImages' });

    fireEvent.click(screen.getByRole('button', { name: 'Remove 3 images' }));
    const result = await screen.findByTestId('storage-cleanup-result');
    expect(callsTo('database:promptImageRetention:run')).toEqual([['database:promptImageRetention:run', { previewId: 'p-1' }]]);
    // The actual amount is reported, and the drift from the estimate is named.
    expect(result.textContent).toContain('Freed 2.0 MB from 2 images (4 saved copies)');
    expect(result.textContent).toContain('The estimate was 3.0 MB');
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
    fireEvent.click(await screen.findByLabelText(/Prompt images/));
    fireEvent.click(screen.getByRole('button', { name: 'Estimate' }));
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
    fireEvent.change(screen.getByLabelText('Older than'), { target: { value: '90' } });
    resolvePreview({ success: true, category: 'toolOutputs', matchingRows: 5, imageCount: 0, payloadBytes: 50, previewId: 'old' });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('storage-cleanup-preview')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Remove / })).toBeNull();
  });

  it('asks for a new estimate when the run rejects a stale preview', async () => {
    installIpc({
      ...maintenance(),
      'database:promptImageRetention:preview': () => ({ success: true, category: 'outputImages', matchingRows: 2, imageCount: 2, payloadBytes: 20, previewId: 'p-1' }),
      'database:promptImageRetention:run': () => ({ success: false, error: 'preview expired' }),
    });
    confirmMock.mockResolvedValue(true);
    render(<StoragePanel />);
    fireEvent.click(await screen.findByLabelText(/Output images/));
    fireEvent.click(screen.getByRole('button', { name: 'Estimate' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove 2 images' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('preview expired');
    // A run can fail after earlier rows were already cleaned, so it must not claim nothing changed.
    expect(alert.textContent).not.toContain('Nothing was removed');
    expect(alert.textContent).toContain('may already have been removed');
    expect(alert.textContent).toContain('Estimate again');
    expect(screen.queryByRole('button', { name: /^Remove / })).toBeNull();
  });

  it('shows limits instead of failures when the backend has no maintenance handlers', async () => {
    installIpc({});
    render(<StoragePanel />);
    await screen.findByTestId('storage-unsupported');
    fireEvent.click(screen.getByRole('button', { name: 'Estimate' }));
    await screen.findByTestId('storage-cleanup-unsupported');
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
    expect((await screen.findByTestId('storage-cleanup-unsupported')).textContent).toBe('Image cleanup needs SQLite.');
  });

  it('compacts only after confirmation and reports the measured change', async () => {
    installIpc({
      ...maintenance(),
      'database:vacuum': () => ({
        success: true,
        result: { durationMs: 1500, freelistPagesBefore: 10, bytesReclaimed: 5 * 1e6, diskBytesReclaimed: 4 * 1e6 },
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
    [-2 * 1e6, 'take 2.0 MB more for now'],
    [null, 'Disk usage was not measured'],
    [undefined, 'Disk usage was not measured'],
  ])('reports a measured disk change of %s accurately', async (diskBytesReclaimed, expected) => {
    installIpc({
      ...maintenance(),
      'database:vacuum': () => ({
        success: true,
        result: { durationMs: 10, freelistPagesBefore: 0, bytesReclaimed: 1e6, diskBytesReclaimed },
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

// The contracts of database:storageFiles, database:storageAnalysis and
// database:storageAnalysisProgress, with the sizes of a real large install.
const GB = 1e9;
const BACKUP_NEWEST = '2026-12-10T10:00:00.000Z';
const BACKUP_OLDER = '2026-12-09T22:00:00.000Z';

function storageFiles(overrides: Record<string, unknown> = {}) {
  const files = [
    { kind: 'legacy', label: 'PGLite backup', bytes: 6.5 * GB, modifiedAt: '2026-03-01T00:00:00.000Z' },
    { kind: 'legacy', label: 'PGLite backup', bytes: 6.4 * GB, modifiedAt: '2026-02-01T00:00:00.000Z' },
    { kind: 'legacy', label: 'PGLite backup', bytes: 6.3 * GB, modifiedAt: '2026-01-01T00:00:00.000Z' },
    { kind: 'legacy', label: 'Migrated PGLite database', bytes: 0.5 * GB, modifiedAt: null },
    { kind: 'recovery', label: 'Recovery copy', bytes: 0.4 * GB, modifiedAt: '2026-06-01T00:00:00.000Z' },
    { kind: 'backup', label: 'Database backup', bytes: 10.99 * GB, modifiedAt: BACKUP_OLDER },
    { kind: 'backup', label: 'Database backup', bytes: 10.99 * GB, modifiedAt: BACKUP_NEWEST },
    { kind: 'database', label: 'Session database', bytes: 11.03 * GB, modifiedAt: BACKUP_NEWEST },
    { kind: 'journal', label: 'Write-ahead log', bytes: 0.12 * GB, modifiedAt: BACKUP_NEWEST },
  ];
  const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
  return { success: true, totalBytes, partial: false, files, ...overrides };
}

const ANALYSIS = {
  success: true,
  databaseBytes: 11.03 * GB,
  groups: [
    { label: 'Messages', bytes: 8.1 * GB },
    { label: 'Message indexes', bytes: 1.9 * GB },
    { label: 'Unused pages', bytes: 0.6 * GB },
    { label: 'Other tables', bytes: 0.43 * GB },
  ],
  messages: [
    { label: 'Tool output', bytes: 5.2 * GB },
    { label: 'Tool calls', bytes: 1.4 * GB },
    { label: 'Agent replies', bytes: 0.3 * GB },
    { label: 'Extracted search text', bytes: 0.9 * GB },
    { label: 'Images', bytes: 0.7 * GB },
  ],
  messageCount: 412345,
  analyzedAt: '2026-12-11T06:00:00.000Z',
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('StoragePanel storage accounting', () => {
  beforeEach(() => confirmMock.mockReset());
  afterEach(() => {
    cleanup();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('accounts for every file on disk in decimal units, with each backup dated and older copies subtotaled', async () => {
    installIpc({
      ...maintenance(),
      'database:storageSummary': () => ({ success: true, databaseBytes: 11.03 * GB, reusableBytes: 0.04 * GB }),
      'database:storageFiles': () => storageFiles(),
    });
    render(<StoragePanel />);
    expect((await screen.findByTestId('storage-total')).textContent).toContain('53.23 GB');
    expect(screen.getByTestId('storage-summary-database').textContent).toBe('11.03 GB');
    expect(screen.getByTestId('storage-summary-reusable').textContent).toBe('40.0 MB');

    // Database file + write-ahead log, as one part.
    expect(screen.getByTestId('storage-part-database').textContent).toContain('11.15 GB');
    const backups = screen.getByTestId('storage-part-backups');
    expect(backups.textContent).toContain('21.98 GB');
    expect(screen.getByTestId('storage-backup-count').textContent).toBe('2 backups');
    const rows = screen.getAllByTestId('storage-backup-row');
    // Newest first, each with its own date and size.
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining(new Date(BACKUP_NEWEST).toLocaleString()),
      expect.stringContaining(new Date(BACKUP_OLDER).toLocaleString()),
    ]);
    expect(rows[0].textContent).toContain('10.99 GB');
    expect(backups.textContent).toContain('keeps 2');

    // Legacy and recovery copies are separate, under one subtotal.
    expect(screen.getByTestId('storage-part-older').textContent).toContain('20.10 GB');
    expect(screen.getByTestId('storage-part-legacy').textContent).toContain('19.70 GB');
    expect(screen.getByTestId('storage-part-recovery').textContent).toContain('400.0 MB');
    expect(screen.getByTestId('storage-part-legacy').textContent).toContain('4 items');

    // Reading the file list must not start a database scan.
    expect(callsTo('database:storageAnalysis')).toHaveLength(0);
    expect(callsTo('database:storageAnalysisProgress')).toHaveLength(0);
    expect(callsTo('database:storageFiles')).toEqual([['database:storageFiles']]);
  });

  it('says when backups on disk exceed the kept-copies setting and when the file list is partial', async () => {
    installIpc({
      ...maintenance({ backupCopiesKept: 1 }),
      'database:storageSummary': () => ({ success: true, databaseBytes: 11.03 * GB, reusableBytes: 0 }),
      'database:storageFiles': () => storageFiles({ partial: true }),
    });
    render(<StoragePanel />);
    expect((await screen.findByTestId('storage-total')).textContent).toContain('53.23 GB');
    expect(screen.getByTestId('storage-files-partial').textContent).toContain('could not be measured');
    expect(screen.getByTestId('storage-part-backups').textContent).toContain('2 on disk. The setting below keeps 1');
  });

  it('falls back to the database size alone when the file list is unavailable', async () => {
    installIpc({
      ...maintenance(),
      'database:storageSummary': () => ({ success: true, databaseBytes: 11.03 * GB, reusableBytes: 0 }),
      'database:storageFiles': () => ({ success: false, error: 'EACCES' }),
    });
    render(<StoragePanel />);
    expect((await screen.findByTestId('storage-summary-database')).textContent).toBe('11.03 GB');
    expect((await screen.findByTestId('storage-files-error')).textContent).toContain('EACCES');
    expect(screen.queryByTestId('storage-total')).toBeNull();
  });

  it('analyzes the database only on request, shows progress, and stops polling when done', async () => {
    const pending = deferred<typeof ANALYSIS>();
    installIpc({
      ...maintenance(),
      'database:storageSummary': () => ({ success: true, databaseBytes: 11.03 * GB, reusableBytes: 0 }),
      'database:storageFiles': () => storageFiles(),
      'database:storageAnalysis': () => pending.promise,
      'database:storageAnalysisProgress': () => ({ success: true, stage: 'messages', processed: 250, total: 1000 }),
    });
    render(<StoragePanel />);
    const analyze = await screen.findByTestId('storage-analyze');
    expect(screen.queryByTestId('storage-analysis')).toBeNull();
    fireEvent.click(analyze);
    expect((await screen.findByTestId('storage-analysis-progress')).textContent).toContain('25%');
    expect((screen.getByTestId('storage-analyze') as HTMLButtonElement).disabled).toBe(true);

    pending.resolve(ANALYSIS);
    const analysis = await screen.findByTestId('storage-analysis');
    expect(callsTo('database:storageAnalysis')).toEqual([['database:storageAnalysis']]);
    expect(callsTo('database:storageAnalysisProgress').every((c) => c.length === 1)).toBe(true);
    // Whole-database page sizes, each with its share of the database.
    expect(analysis.textContent).toContain('Messages');
    expect(analysis.textContent).toContain('8.10 GB');
    expect(analysis.textContent).toContain('73%');
    expect(analysis.textContent).toContain('Unused pages');
    // Message content by type is a separate list, not mixed into the page sizes.
    const messages = screen.getByTestId('storage-message-breakdown');
    expect(messages.textContent).toContain('Tool output');
    expect(messages.textContent).toContain('5.20 GB');
    expect(messages.textContent).toContain('412,345 messages');
    // Search text and images each get their own measured bar, and nothing claims they are removable.
    expect(messages.textContent).toContain('Extracted search text');
    expect(messages.textContent).toContain('900.0 MB');
    expect(messages.textContent).toContain('extracted search text');
    expect(messages.textContent).toContain('Images are counted separately');
    expect(messages.textContent).toContain('Preview cleanup');
    expect(analysis.contains(messages)).toBe(false);
    expect(screen.queryByTestId('storage-analysis-progress')).toBeNull();

    const polls = callsTo('database:storageAnalysisProgress').length;
    await new Promise((r) => setTimeout(r, 700));
    expect(callsTo('database:storageAnalysisProgress')).toHaveLength(polls);
  });

  it('keeps small database groups expandable below the largest five', async () => {
    const groups = Array.from({ length: 8 }, (_, i) => ({ label: 'Group ' + i, bytes: 8 - i }));
    installIpc({
      ...maintenance(),
      'database:storageAnalysis': () => ({ ...ANALYSIS, databaseBytes: 36, groups }),
    });
    render(<StoragePanel />);
    fireEvent.click(await screen.findByTestId('storage-analyze'));
    const analysis = await screen.findByTestId('storage-analysis');
    expect(analysis.querySelector('details')?.open).toBe(false);
    expect(analysis.querySelector('details')?.textContent).toContain('Group 5');
    expect(analysis.querySelector('details')?.textContent).not.toContain('Group 4');
    fireEvent.click(screen.getByText('3 more groups'));
    expect(analysis.querySelector('details')?.open).toBe(true);
  });

  it('shows the message breakdown alone when page sizes are unavailable, and reports a failed analysis', async () => {
    let answer: Record<string, unknown> = { ...ANALYSIS, groups: [], groupsUnavailable: true };
    installIpc({
      ...maintenance(),
      'database:storageSummary': () => ({ success: true, databaseBytes: 11.03 * GB, reusableBytes: 0 }),
      'database:storageFiles': () => storageFiles(),
      'database:storageAnalysis': () => answer,
      'database:storageAnalysisProgress': () => ({ success: true, stage: 'idle', processed: 0, total: 0 }),
    });
    render(<StoragePanel />);
    fireEvent.click(await screen.findByTestId('storage-analyze'));
    expect((await screen.findByTestId('storage-analysis-groups-unavailable')).textContent).toContain('not available');
    expect(screen.getByTestId('storage-message-breakdown').textContent).toContain('Tool output');

    answer = { success: false, error: 'An analysis is already running.' };
    fireEvent.click(screen.getByTestId('storage-analyze'));
    expect((await screen.findByTestId('storage-analysis-error')).textContent).toContain('already running');
    expect((screen.getByTestId('storage-analyze') as HTMLButtonElement).disabled).toBe(false);
  });

  it('refreshes the file list after a cleanup and marks an earlier analysis as out of date', async () => {
    installIpc({
      ...maintenance(),
      'database:storageSummary': () => ({ success: true, databaseBytes: 11.03 * GB, reusableBytes: 0 }),
      'database:storageFiles': () => storageFiles(),
      'database:storageAnalysis': () => ANALYSIS,
      'database:storageAnalysisProgress': () => ({ success: true, stage: 'idle', processed: 0, total: 0 }),
      'database:promptImageRetention:preview': () => ({ success: true, category: 'toolOutputs', matchingRows: 9, imageCount: 0, payloadBytes: 2 * GB, previewId: 't' }),
      'database:promptImageRetention:run': () => ({ success: true, category: 'toolOutputs', rowsRewritten: 9, imageCount: 0, payloadBytes: 2 * GB }),
    });
    confirmMock.mockResolvedValue(true);
    render(<StoragePanel />);
    fireEvent.click(await screen.findByTestId('storage-analyze'));
    await screen.findByTestId('storage-analysis');
    expect(screen.queryByTestId('storage-analysis-stale')).toBeNull();

    fireEvent.click(screen.getByTestId('storage-cleanup-estimate'));
    fireEvent.click(await screen.findByTestId('storage-cleanup-run'));
    await screen.findByTestId('storage-cleanup-result');
    await waitFor(() => expect(callsTo('database:storageFiles')).toHaveLength(2));
    expect(screen.getByTestId('storage-analysis-stale').textContent).toContain('Analyze again');
    // Still exactly one scan: refreshing never re-runs the analysis.
    expect(callsTo('database:storageAnalysis')).toHaveLength(1);
  });

  it('refreshes sizes on request without scanning, and flags an analysis whose database size has since changed', async () => {
    let databaseBytes = 11.03 * GB;
    let backupBytes = 10.99 * GB;
    installIpc({
      ...maintenance(),
      'database:storageSummary': () => ({ success: true, databaseBytes, reusableBytes: 0 }),
      'database:storageFiles': () => {
        const base = storageFiles();
        const files = base.files.map((f) => (f.kind === 'backup' ? { ...f, bytes: backupBytes } : f));
        return { ...base, files, totalBytes: files.reduce((sum, f) => sum + f.bytes, 0) };
      },
      'database:storageAnalysis': () => ANALYSIS,
      'database:storageAnalysisProgress': () => ({ success: true, stage: 'idle', processed: 0, total: 0 }),
    });
    render(<StoragePanel />);
    fireEvent.click(await screen.findByTestId('storage-analyze'));
    await screen.findByTestId('storage-analysis');

    // Same size as measured: a refresh alone does not call the analysis stale.
    fireEvent.click(screen.getByTestId('storage-refresh'));
    await waitFor(() => expect(callsTo('database:storageFiles')).toHaveLength(2));
    await waitFor(() => expect((screen.getByTestId('storage-refresh') as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByTestId('storage-analysis-stale')).toBeNull();

    backupBytes = 5 * GB;
    databaseBytes = 11.5 * GB;
    fireEvent.click(screen.getByTestId('storage-refresh'));
    await waitFor(() => expect(screen.getByTestId('storage-part-backups').textContent).toContain('10.00 GB'));
    expect(screen.getByTestId('storage-summary-database').textContent).toBe('11.50 GB');
    expect(screen.getByTestId('storage-analysis-stale').textContent).toContain('now 11.50 GB. It was 11.03 GB when measured');
    expect(callsTo('database:storageSummary')).toHaveLength(3);
    expect(callsTo('database:storageAnalysis')).toHaveLength(1);
    expect(callsTo('database:storageFiles').every((c) => c.length === 1)).toBe(true);
  });

  it('marks an analysis stale when a cleanup finishes while it is still running', async () => {
    const pending = deferred<typeof ANALYSIS>();
    installIpc({
      ...maintenance(),
      'database:storageSummary': () => ({ success: true, databaseBytes: 11.03 * GB, reusableBytes: 0 }),
      'database:storageFiles': () => storageFiles(),
      'database:storageAnalysis': () => pending.promise,
      'database:storageAnalysisProgress': () => ({ success: true, stage: 'pages', processed: 0, total: 0 }),
      'database:promptImageRetention:preview': () => ({ success: true, category: 'toolOutputs', matchingRows: 9, imageCount: 0, payloadBytes: 2 * GB, previewId: 't' }),
      'database:promptImageRetention:run': () => ({ success: true, category: 'toolOutputs', rowsRewritten: 9, imageCount: 0, payloadBytes: 2 * GB }),
    });
    confirmMock.mockResolvedValue(true);
    render(<StoragePanel />);
    fireEvent.click(await screen.findByTestId('storage-analyze'));
    expect((await screen.findByTestId('storage-analysis-progress')).textContent).toContain('Measuring tables and indexes');

    fireEvent.click(screen.getByTestId('storage-cleanup-estimate'));
    fireEvent.click(await screen.findByTestId('storage-cleanup-run'));
    await screen.findByTestId('storage-cleanup-result');
    pending.resolve(ANALYSIS);
    await screen.findByTestId('storage-analysis');
    expect(screen.getByTestId('storage-analysis-stale').textContent).toContain('before the latest change');
  });

  it.each(['button', 'unmount'])('stops a running scan on %s', async (method) => {
    const pending = deferred<Record<string, unknown>>();
    installIpc({
      ...maintenance(),
      'database:storageAnalysis': () => pending.promise,
      'database:storageAnalysisCancel': () => {
        pending.resolve({ success: false, cancelled: true });
        return { success: true };
      },
    });
    const view = render(<StoragePanel />);
    fireEvent.click(await screen.findByTestId('storage-analyze'));
    if (method === 'button') {
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel analysis' }));
      await waitFor(() => expect(screen.queryByTestId('storage-analysis-progress')).toBeNull());
      expect(screen.queryByTestId('storage-analysis-error')).toBeNull();
    } else view.unmount();
    expect(callsTo('database:storageAnalysisCancel')).toHaveLength(1);
  });

  it('shows how many bytes could not be classified in oversized messages', async () => {
    installIpc({
      ...maintenance(),
      'database:storageAnalysis': () => ({ ...ANALYSIS, unclassifiedBytes: 2 * GB, unclassifiedCount: 8 }),
    });
    render(<StoragePanel />);
    fireEvent.click(await screen.findByTestId('storage-analyze'));
    expect((await screen.findByTestId('storage-unclassified')).textContent).toContain('8 messages (2.00 GB)');
  });
});
