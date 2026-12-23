// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  SELF_HOSTED_NODE_CHANNELS,
  type SelfHostedNodeRecord,
} from '../../../../../shared/selfHostedNode';
import { SelfHostedNodeSection } from '../SelfHostedNodeSection';

type Handler = (payload?: unknown) => unknown;

const handlers = new Map<string, Handler>();
const calls: { channel: string; payload: unknown }[] = [];

const record: SelfHostedNodeRecord = {
  deviceId: 'selfhosted-1',
  nodeId: 'node-1',
  name: 'my-vps',
  serverDir: '/home/me/nimbalyst-node',
  workspace: { projectId: 'project-1', branch: 'main' },
  issuedAt: '2026-12-12T00:00:00.000Z',
};

function callsTo(channel: string): unknown[] {
  return calls.filter((call) => call.channel === channel).map((call) => call.payload);
}

beforeEach(() => {
  handlers.clear();
  calls.length = 0;
  handlers.set(SELF_HOSTED_NODE_CHANNELS.list, () => ({ success: true, data: [] }));
  (window as unknown as { electronAPI: { invoke: unknown } }).electronAPI = {
    invoke: vi.fn((channel: string, payload?: unknown) => {
      calls.push({ channel, payload });
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`Unexpected channel ${channel}`);
      return Promise.resolve(handler(payload));
    }),
  };
});

afterEach(cleanup);

function fillAndSubmit(): void {
  fireEvent.change(screen.getByTestId('self-hosted-node-name'), { target: { value: ' my-vps ' } });
  fireEvent.change(screen.getByTestId('self-hosted-node-dir'), { target: { value: '/home/me/nimbalyst-node' } });
  fireEvent.click(screen.getByTestId('self-hosted-node-add'));
}

describe('SelfHostedNodeSection', () => {
  it('sends workspacePath, name and serverDir and shows the folder, warning and the six commands', async () => {
    handlers.set(SELF_HOSTED_NODE_CHANNELS.export, () => ({
      success: true,
      data: { cancelled: false, record: { ...record, serverDir: '/srv/normalized-node' }, bundleDir: '/tmp/out/my-vps' },
    }));
    render(<SelfHostedNodeSection workspacePath="/project" />);
    await waitFor(() => expect(callsTo(SELF_HOSTED_NODE_CHANNELS.list)).toHaveLength(1));

    fillAndSubmit();

    await screen.findByTestId('self-hosted-node-result');
    expect(callsTo(SELF_HOSTED_NODE_CHANNELS.export)).toEqual([
      { workspacePath: '/project', name: 'my-vps', serverDir: '/home/me/nimbalyst-node' },
    ]);
    expect(screen.getByTestId('self-hosted-node-bundle-dir').textContent).toBe('/tmp/out/my-vps');
    expect(screen.getByTestId('self-hosted-node-warning').textContent).toContain('contains your sync key');
    const commands = screen.getAllByTestId('self-hosted-node-command').map((node) => node.textContent ?? '');
    expect(commands).toHaveLength(6);
    expect(commands[0]).toContain('scp -r');
    expect(commands[0]).not.toContain('/.');
    expect(commands[1]).toContain('git clone');
    expect(commands[1]).toContain('corepack enable');
    expect(commands[2]).toBe('claude');
    expect(commands[3]).toContain('sed -i');
    expect(commands[4]).toContain('loginctl enable-linger');
    expect(commands[5]).toContain('systemctl --user enable --now');
    const all = commands.join('\n');
    expect(all).not.toContain('sudo');
    // Commands use the directory the main process normalized, not the typed one.
    expect(all).toContain('/srv/normalized-node');
    expect(all).not.toContain('/home/me/nimbalyst-node');
  });

  it('shows nothing when the folder picker was cancelled', async () => {
    handlers.set(SELF_HOSTED_NODE_CHANNELS.export, () => ({ success: true, data: { cancelled: true } }));
    render(<SelfHostedNodeSection workspacePath="/project" />);

    fillAndSubmit();

    await waitFor(() => expect(callsTo(SELF_HOSTED_NODE_CHANNELS.export)).toHaveLength(1));
    await waitFor(() => expect((screen.getByTestId('self-hosted-node-add') as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByTestId('self-hosted-node-result')).toBeNull();
    expect(screen.queryByTestId('self-hosted-node-export-error')).toBeNull();
  });

  it('renders an export error and no result', async () => {
    handlers.set(SELF_HOSTED_NODE_CHANNELS.export, () => ({
      success: false,
      error: { code: 'unknown', message: 'The sync server is not reachable.' },
    }));
    render(<SelfHostedNodeSection workspacePath="/project" />);

    fillAndSubmit();

    const alert = await screen.findByTestId('self-hosted-node-export-error');
    expect(alert.textContent).toBe('The sync server is not reachable.');
    expect(screen.queryByTestId('self-hosted-node-result')).toBeNull();
  });

  it('removes a server only after a second confirming click, by deviceId', async () => {
    handlers.set(SELF_HOSTED_NODE_CHANNELS.list, () => ({ success: true, data: [record] }));
    handlers.set(SELF_HOSTED_NODE_CHANNELS.remove, () => ({ success: true, data: [] }));
    render(<SelfHostedNodeSection workspacePath="/project" />);

    fireEvent.click(await screen.findByTestId('self-hosted-node-remove-selfhosted-1'));
    expect(callsTo(SELF_HOSTED_NODE_CHANNELS.remove)).toHaveLength(0);

    fireEvent.click(await screen.findByTestId('self-hosted-node-remove-confirmed'));

    await waitFor(() => expect(screen.queryByTestId('self-hosted-node-list')).toBeNull());
    expect(callsTo(SELF_HOSTED_NODE_CHANNELS.remove)).toEqual([{ deviceId: 'selfhosted-1' }]);
  });
});
