// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { release } from 'node:os';
const clients = vi.hoisted(() => [] as Array<{ capture: ReturnType<typeof vi.fn> }>);
vi.mock('posthog-node', () => ({ PostHog: class {
  capture = vi.fn();
  constructor() { clients.push(this); }
} }));
import { PostHogSink } from '../PostHogSink';

describe('PostHog renderer context', () => {
  beforeEach(() => { clients.length = 0; });
  it('supplies OS context only for renderer events without inventing browser values', () => {
    const sink = new PostHogSink('nimbalyst_test');
    sink.track('editor_type_opened', { editor_category: 'markdown' }, { renderer: true });
    const props = clients[0].capture.mock.calls[0][0].properties;
    expect(props).toMatchObject({ $os_version: release(), $lib: 'posthog-node' });
    expect(props.$os).toBe(({ darwin: 'Mac OS X', win32: 'Windows', linux: 'Linux' } as Record<string, string>)[process.platform] ?? process.platform);
    expect(props).not.toHaveProperty('$current_url');
    expect(props).not.toHaveProperty('$screen_height');
    sink.track('user_created', { source: 'main' });
    expect(clients[0].capture.mock.calls[1][0].properties).toEqual({ source: 'main' });
  });
  it('preserves caller context overrides and the separate session-start client', () => {
    const sink = new PostHogSink('nimbalyst_test');
    sink.track('editor_type_opened', { $os: 'caller', $lib: 'caller-lib' }, { renderer: true });
    expect(clients[0].capture.mock.calls[0][0].properties).toMatchObject({ $os: 'caller', $lib: 'caller-lib' });
    sink.track('nimbalyst_session_start', { $session_id: 'uuid' });
    expect(clients[1].capture).toHaveBeenCalledExactlyOnceWith({ distinctId: 'nimbalyst_test', event: 'nimbalyst_session_start', properties: { $session_id: 'uuid' } });
  });
});
