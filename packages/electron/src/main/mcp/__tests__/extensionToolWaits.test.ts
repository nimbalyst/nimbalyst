// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { ExtensionToolWaits } from '../tools/extensionToolWaits';
import type { ExtensionToolPresented, ExtensionToolResponse } from '@nimbalyst/runtime/ai/server/transcript/parsers/extensionToolRows';

const row: ExtensionToolPresented = {
  type: 'extension_tool_presented', version: 1, callId: 'call-a', waitId: 'wait-a',
  extensionId: 'example.forms', toolName: 'mcp__nimbalyst-forms__forms_choose', arguments: {}, presented: null,
};
const owner = {};

function harness() {
  const rows: Array<{ sessionId: string; content: ExtensionToolPresented | ExtensionToolResponse }> = [];
  const store = {
    append: vi.fn(async (sessionId: string, content: ExtensionToolPresented | ExtensionToolResponse) => { rows.push({ sessionId, content }); }),
    async readResponse(sessionId: string, waitId: string) {
      const response = rows.find(entry => entry.sessionId === sessionId && entry.content.waitId === waitId &&
        entry.content.type === 'extension_tool_response')?.content;
      return response?.type === 'extension_tool_response' ? response : undefined;
    },
    changed: vi.fn(), pending: vi.fn(),
  };
  const waits = new ExtensionToolWaits(store);
  const input = { sessionId: 'session', owner, row };
  const ready = (presented = row) => vi.waitFor(() => expect(waits.isAwaiting(input.sessionId, presented, owner)).toBe(true));
  return { waits, input, rows, store, ready };
}

afterEach(() => vi.useRealTimers());

it('persists the first answer before returning it to the MCP request', async () => {
  const { waits, input, rows, ready } = harness();
  const result = waits.wait(input);
  await ready();
  const first = waits.submit('session', row, owner, { choice: 'first' });
  expect(await waits.submit('session', row, owner, { choice: 'second' })).toBe(false);
  await expect(first).resolves.toBe(true);
  await expect(result).resolves.toEqual({ status: 'submitted', value: { choice: 'first' } });
  expect(rows).toHaveLength(2);
});

it('keeps the claimed submit when transport abort and stop arrive during its database append', async () => {
  const { waits, input, rows, ready, store } = harness();
  const controller = new AbortController();
  const result = waits.wait({ ...input, extra: { signal: controller.signal } });
  await ready();
  const writing = Promise.withResolvers<void>();
  const append = Promise.withResolvers<void>();
  const persist = store.append.getMockImplementation()!;
  store.append.mockImplementationOnce(async (sessionId, content) => {
    writing.resolve();
    await append.promise;
    await persist(sessionId, content);
  });
  const submit = waits.submit('session', row, owner, { accepted: true });
  await writing.promise;
  controller.abort();
  waits.cancelWhere(wait => wait.sessionId === 'session', 'session-stopped');
  append.resolve();
  await expect(submit).resolves.toBe(true);
  await expect(result).resolves.toEqual({ status: 'submitted', value: { accepted: true } });
  expect(rows.slice(1).map(({ content }) => content)).toEqual([expect.objectContaining({ status: 'submitted' })]);
});

it('returns a durable cancellation and ignores actions from another window or session', async () => {
  const { waits, input, rows, ready } = harness();
  const result = waits.wait(input);
  await ready();
  expect(await waits.submit('session', row, {}, true)).toBe(false);
  expect(await waits.submit('other-session', row, owner, true)).toBe(false);
  expect(await waits.cancel('session', row, owner, 'No thanks')).toBe(true);
  await expect(result).resolves.toEqual({ status: 'cancelled', reason: 'No thanks' });
  expect(rows[1].content).toMatchObject({ type: 'extension_tool_response', status: 'cancelled', reason: 'No thanks' });
});

it.each(['session-stopped', 'session-archived', 'extension-disabled', 'extension-reloaded'])(
  'settles only the affected wait on %s', async reason => {
    const { waits, input, ready } = harness();
    const other = { ...row, callId: 'call-b', waitId: 'wait-b' };
    const result = waits.wait(input);
    const second = waits.wait({ ...input, row: other });
    await ready(other);
    waits.cancelWhere(wait => wait.row.callId === row.callId, reason);
    await expect(result).resolves.toEqual({ status: 'cancelled', reason });
    expect(waits.isAwaiting('session', other, owner)).toBe(true);
    await waits.submit('session', other, owner, null);
    await expect(second).resolves.toEqual({ status: 'submitted', value: null });
  },
);

it('settles transport abort and detaches its keepalive and window listener', async () => {
  const { waits, input, ready, rows } = harness();
  const controller = new AbortController();
  const detach = vi.fn();
  let close: (() => void) | undefined;
  const result = waits.wait({ ...input, extra: { signal: controller.signal }, onWindowClosed(listener) {
    close = listener;
    return detach;
  } });
  await ready();
  controller.abort();
  close?.();
  await expect(result).resolves.toEqual({ status: 'cancelled', reason: 'aborted' });
  expect(rows).toHaveLength(2);
  expect(detach).toHaveBeenCalledOnce();
});

it('settles a closed window and ignores subsequent submissions', async () => {
  const { waits, input, ready } = harness();
  let close: (() => void) | undefined;
  const result = waits.wait({ ...input, onWindowClosed(listener) { close = listener; return () => {}; } });
  await ready();
  close?.();
  expect(await waits.submit('session', row, owner, 1)).toBe(false);
  await expect(result).resolves.toEqual({ status: 'cancelled', reason: 'window-closed' });
});

it('survives renderer reload and delivers an answer past ten minutes', async () => {
  vi.useFakeTimers();
  const { waits, input, rows } = harness();
  const notify = vi.fn();
  const result = waits.wait({ ...input, request: { params: { _meta: { progressToken: 7 } } }, extra: { sendNotification: notify } });
  await vi.advanceTimersByTimeAsync(11 * 60_000);
  const reloadedIdentity = JSON.parse(JSON.stringify(rows[0].content));
  expect(waits.isAwaiting('session', reloadedIdentity, owner)).toBe(true);
  expect(notify).toHaveBeenCalledTimes(11);
  await waits.submit('session', reloadedIdentity, owner, ['late answer']);
  await expect(result).resolves.toEqual({ status: 'submitted', value: ['late answer'] });
  expect(vi.getTimerCount()).toBe(0);
});

it('times out a wait only at its configured deadline', async () => {
  vi.useFakeTimers();
  const { waits, input } = harness();
  const result = waits.wait({ ...input, timeoutMs: 10_000 });
  await vi.advanceTimersByTimeAsync(9_999);
  expect(waits.isAwaiting('session', row, owner)).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toEqual({ status: 'cancelled', reason: 'timeout' });
});

it('keeps two identical invocations independent by provider call id', async () => {
  const { waits, input, ready, rows } = harness();
  const other = { ...row, callId: 'call-b', waitId: 'wait-b' };
  const first = waits.wait(input);
  const second = waits.wait({ ...input, row: other });
  await ready(other);
  await waits.submit('session', other, owner, 'answer B');
  expect(waits.isAwaiting('session', row, owner)).toBe(true);
  await waits.submit('session', row, owner, 'answer A');
  await expect(first).resolves.toEqual({ status: 'submitted', value: 'answer A' });
  await expect(second).resolves.toEqual({ status: 'submitted', value: 'answer B' });
  expect(rows.slice(2).map(entry => entry.content.waitId)).toEqual(['wait-b', 'wait-a']);
});

it('rejects malformed and oversized submissions and leaves the wait open', async () => {
  const { waits, input, ready, rows } = harness();
  const result = waits.wait(input);
  await ready();
  await expect(waits.submit('session', row, owner, { nested: undefined })).rejects.toThrow('plain JSON');
  await expect(waits.submit('session', row, owner, 'é'.repeat(32_768))).rejects.toThrow('exceeds 64 KiB');
  expect(rows).toHaveLength(1);
  await waits.submit('session', row, owner, false);
  await expect(result).resolves.toEqual({ status: 'submitted', value: false });
});

it('reconciles an orphan once and preserves replies and the original presented row', async () => {
  const { store, rows } = harness();
  await store.append('session', row);
  const first = new ExtensionToolWaits(store);
  expect(await first.reconcileOrphan('session', row)).toBe(true);
  const second = new ExtensionToolWaits(store);
  expect(await second.reconcileOrphan('session', row)).toBe(false);
  expect(rows.map(entry => entry.content)).toEqual([row, expect.objectContaining({
    type: 'extension_tool_response', waitId: 'wait-a', status: 'cancelled', reason: 'app-restarted',
  })]);
});
