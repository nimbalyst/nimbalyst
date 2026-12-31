// @vitest-environment node
import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('child_process', () => ({ spawn, execFile: vi.fn() }));

import { openExternalEditor } from '../externalEditor';

/** Like the real spawn: a program that is not installed fails with a later 'error' event, not a throw. */
function installPrograms(...installed: string[]) {
  spawn.mockReset().mockImplementation((program: string) => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    process.nextTick(() => installed.includes(program)
      ? child.emit('spawn')
      : child.emit('error', Object.assign(new Error(`spawn ${program} ENOENT`), { code: 'ENOENT' })));
    return child;
  });
}

describe('openExternalEditor', () => {
  const originalPlatform = process.platform;
  const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { value, configurable: true });
  beforeEach(() => setPlatform('linux'));
  afterEach(() => setPlatform(originalPlatform));

  it('linux: runs a terminal editor in a terminal, with the path quoted', async () => {
    installPrograms('xdg-terminal-exec');
    await openExternalEditor('nvim', "/project/it's $HOME.md", true);
    const [program, args] = spawn.mock.calls[0];
    expect(program).toBe('xdg-terminal-exec');
    expect(args.slice(0, 2)).toEqual(['bash', '-c']);
    expect(args[2]).toContain(`'nvim' '/project/it'\\''s $HOME.md'`);
  });

  it('linux: fails when a terminal editor has no terminal', async () => {
    installPrograms('vim');
    await expect(openExternalEditor('vim', '/project/a.md', true)).rejects.toThrow('No terminal emulator found');
  });

  it('macOS: runs a terminal editor through osascript', async () => {
    setPlatform('darwin');
    installPrograms('osascript');
    await openExternalEditor('vim', '/project/a.md', true);
    expect(spawn.mock.calls[0][1][1]).toContain(`do script "vim '/project/a.md'"`);
  });

  it('starts a GUI editor directly and fails when it is not installed', async () => {
    installPrograms('code');
    await openExternalEditor('code', '/project/a.md', false);
    expect(spawn.mock.calls[0].slice(0, 2)).toEqual(['code', ['/project/a.md']]);
    await expect(openExternalEditor('cursor', '/project/a.md', false)).rejects.toThrow('Could not find "cursor"');
  });
});
