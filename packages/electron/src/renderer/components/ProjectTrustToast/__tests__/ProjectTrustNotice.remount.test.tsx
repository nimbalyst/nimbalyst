// @vitest-environment jsdom
/**
 * P1: the "default applied" notice must come from the project's trust record,
 * not from the one-shot result of `permissions:applyDefaultTrust`. That call
 * writes once and answers 'configured' afterwards, so StrictMode's double
 * effect or any remount used to lose the notice.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider as JotaiProvider } from 'jotai';
import { store } from '@nimbalyst/runtime/store';
import { ProjectTrustNotice } from '../ProjectTrustNotice';
import { ensureTrustBeforeSend } from '../trustGate';

vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({
  MaterialSymbol: ({ icon }: { icon: string }) => <span data-icon={icon} />,
}));
vi.mock('../../../analytics/track', () => ({ track: vi.fn() }));
vi.mock('../../../dialogs/requestConfirmation', () => ({ requestConfirmation: vi.fn(async () => true) }));

interface FakeRecord {
  permissionMode: 'bypass-all' | 'ask' | 'allow-all' | null;
  allowAllUsesClassifier: boolean;
  trustSource: 'default' | 'user';
  defaultNoticeHandled?: boolean;
}

/** A fake main process with the real write-once semantics of applyDefaultTrust. */
function fakeMain() {
  let record: FakeRecord | undefined;
  const state = () => ({
    permissionMode: record?.permissionMode ?? null,
    allowAllUsesClassifier: record?.allowAllUsesClassifier === true,
    trustSource: record?.trustSource ?? 'user',
    neverConfigured: record === undefined,
    hasOwnConfiguration: false,
    defaultNoticePending: record?.trustSource === 'default' && record.defaultNoticeHandled !== true,
  });
  const invoke = vi.fn(async (channel: string) => {
    switch (channel) {
      case 'permissions:applyDefaultTrust':
        if (record) return { outcome: 'configured', state: state() };
        record = { permissionMode: 'bypass-all', allowAllUsesClassifier: true, trustSource: 'default' };
        return { outcome: 'applied', state: state() };
      case 'permissions:getTrustState':
        return state();
      case 'permissions:markDefaultTrustNoticeHandled':
        if (record) record.defaultNoticeHandled = true;
        return state();
      default:
        throw new Error(`Unexpected channel ${channel}`);
    }
  });
  return { invoke, getRecord: () => record };
}

let main: ReturnType<typeof fakeMain>;

beforeEach(() => {
  main = fakeMain();
  (window as unknown as { electronAPI: unknown }).electronAPI = { invoke: main.invoke };
});

afterEach(() => {
  cleanup();
});

const notice = () => screen.queryByTestId('project-trust-notice');

/** The app renders under the runtime store; the send gate writes to it. */
function mount(ui: React.ReactElement) {
  return render(<JotaiProvider store={store}>{ui}</JotaiProvider>);
}

describe('P1: default-applied trust notice survives remounts', () => {
  it('shows default_applied on a second mount after the first mount applied the default', async () => {
    const first = mount(<ProjectTrustNotice workspacePath="/ws" />);
    await waitFor(() => expect(main.getRecord()?.trustSource).toBe('default'));
    first.unmount();

    mount(<ProjectTrustNotice workspacePath="/ws" />);
    await waitFor(() => expect(notice()?.getAttribute('data-kind')).toBe('default_applied'));
  });

  it('shows default_applied under StrictMode', async () => {
    mount(
      <React.StrictMode>
        <ProjectTrustNotice workspacePath="/ws" />
      </React.StrictMode>,
    );
    await waitFor(() => expect(notice()?.getAttribute('data-kind')).toBe('default_applied'));
  });

  it('stays gone after dismiss, across a remount', async () => {
    const first = mount(<ProjectTrustNotice workspacePath="/ws" />);
    await waitFor(() => expect(notice()).not.toBeNull());
    fireEvent.click(screen.getByTestId('project-trust-notice-dismiss'));
    await waitFor(() => expect(main.getRecord()?.defaultNoticeHandled).toBe(true));
    first.unmount();

    mount(<ProjectTrustNotice workspacePath="/ws" />);
    await act(async () => { await Promise.resolve(); });
    await waitFor(() => expect(main.invoke.mock.calls.filter(([channel]) => channel === 'permissions:applyDefaultTrust')).toHaveLength(2));
    expect(notice()).toBeNull();
  });

  it('stays gone after the first message is sent, across a remount', async () => {
    const first = mount(<ProjectTrustNotice workspacePath="/ws" />);
    await waitFor(() => expect(notice()).not.toBeNull());
    await act(async () => {
      await expect(ensureTrustBeforeSend('/ws', 'claude-code', main.invoke as never)).resolves.toBe(true);
    });
    await waitFor(() => expect(notice()).toBeNull());
    await waitFor(() => expect(main.getRecord()?.defaultNoticeHandled).toBe(true));
    first.unmount();

    mount(<ProjectTrustNotice workspacePath="/ws" />);
    await act(async () => { await Promise.resolve(); });
    await waitFor(() => expect(main.invoke.mock.calls.filter(([channel]) => channel === 'permissions:applyDefaultTrust')).toHaveLength(2));
    expect(notice()).toBeNull();
  });
});
