// @vitest-environment node
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { query, type Options } from '@anthropic-ai/claude-agent-sdk';

it('forwards normal process spawn and exit callbacks through the installed Claude SDK', async () => {
  const onProcessSpawned = vi.fn<(pid: number) => void>();
  const onProcessExit = vi.fn<(code: number | null) => void>();
  // The installed SDK accepts these callbacks alongside the default spawner.
  const options = {
    executable: 'node',
    pathToClaudeCodeExecutable: fileURLToPath(new URL('./fixtures/process-observer-cli.mjs', import.meta.url)),
    env: { ...process.env, ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '' },
    persistSession: false,
    settingSources: [],
    onProcessSpawned,
    onProcessExit,
  } satisfies Options & { onProcessSpawned: typeof onProcessSpawned; onProcessExit: typeof onProcessExit };
  const stream = query({ prompt: 'Report the fixture process ID', options });
  const received: string[] = [];
  let pid: number | undefined;
  try {
    for await (const frame of stream) {
      if (frame.type === 'system') received.push(frame.subtype);
      if (frame.type === 'result' && frame.subtype === 'success') {
        received.push(frame.type);
        pid = Number(frame.result);
      }
    }
    expect(received).toEqual(['init', 'result']);
    expect(pid).toBeGreaterThan(0);
    expect(onProcessSpawned.mock.calls.map(([childPid]) => childPid)).toEqual([pid]);
    expect(onProcessExit.mock.calls.map(([code]) => code)).toEqual([0]);
  } finally {
    stream.close();
  }
});
