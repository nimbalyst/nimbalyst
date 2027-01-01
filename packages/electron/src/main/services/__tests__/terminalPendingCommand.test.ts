// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PENDING_COMMAND_PROMPT_TIMEOUT_MS,
  openTerminalWithPendingCommand,
  typePendingCommand,
  validatePendingCommand,
} from '../terminalPendingCommand';

function fakeTerminal(options: { writeResult?: boolean; writeThrows?: boolean; subscribeThrows?: boolean } = {}) {
  let promptListener: (() => void) | null = null;
  let exitListener: (() => void) | null = null;
  const writes: string[] = [];
  return {
    writes,
    firePrompt: () => promptListener?.(),
    fireExit: () => exitListener?.(),
    listenerCount: () => Number(promptListener !== null) + Number(exitListener !== null),
    deps: {
      onFirstPrompt: (_id: string, cb: () => void) => {
        if (options.subscribeThrows) throw new Error('subscribe failed');
        promptListener = cb;
        return () => {
          promptListener = null;
        };
      },
      onExit: (_id: string, cb: () => void) => {
        exitListener = cb;
        return () => {
          exitListener = null;
        };
      },
      write: (_id: string, data: string) => {
        if (options.writeThrows) throw new Error('EBADF');
        writes.push(data);
        return options.writeResult ?? true;
      },
    },
  };
}

describe('validatePendingCommand', () => {
  it('trims trailing line endings', () => {
    expect(validatePendingCommand('curl x | bash\r\n')).toEqual({ ok: true, text: 'curl x | bash' });
  });

  it.each(['echo a\necho b', 'echo a\recho b', 'echo \u001b[31m', 'echo \u0000', 'echo\ta', ''])(
    'rejects %j',
    (command) => {
      expect(validatePendingCommand(command).ok).toBe(false);
    },
  );
});

describe('typePendingCommand', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('waits for the first prompt, then types the command without a newline', async () => {
    const term = fakeTerminal();
    const done = typePendingCommand(term.deps, 't1', 'curl -fsSL https://example.test/install.sh | bash');
    await vi.advanceTimersByTimeAsync(1000);
    expect(term.writes).toEqual([]);
    term.firePrompt();
    await expect(done).resolves.toEqual({ ok: true, promptSeen: true });
    expect(term.writes).toEqual(['curl -fsSL https://example.test/install.sh | bash']);
    expect(term.listenerCount()).toBe(0);
  });

  it('types the command anyway when no prompt arrives within the bound', async () => {
    const term = fakeTerminal();
    const done = typePendingCommand(term.deps, 't1', 'irm https://example.test/install.ps1 | iex');
    await vi.advanceTimersByTimeAsync(PENDING_COMMAND_PROMPT_TIMEOUT_MS - 1);
    expect(term.writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(done).resolves.toEqual({ ok: true, promptSeen: false });
    expect(term.writes).toEqual(['irm https://example.test/install.ps1 | iex']);
    term.firePrompt();
    expect(term.writes).toHaveLength(1);
  });

  it('fails without writing when the shell exits before the first prompt', async () => {
    const term = fakeTerminal();
    const done = typePendingCommand(term.deps, 't1', 'curl x | bash');
    term.fireExit();
    await expect(done).resolves.toMatchObject({ ok: false });
    await vi.advanceTimersByTimeAsync(PENDING_COMMAND_PROMPT_TIMEOUT_MS);
    expect(term.writes).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails when the write throws, settling once', async () => {
    const term = fakeTerminal({ writeThrows: true });
    const done = typePendingCommand(term.deps, 't1', 'curl x | bash');
    term.firePrompt();
    term.firePrompt();
    await expect(done).resolves.toEqual({ ok: false, error: expect.stringContaining('EBADF') });
    expect(term.listenerCount()).toBe(0);
  });

  it('fails when the terminal is gone at write time', async () => {
    const term = fakeTerminal({ writeResult: false });
    const done = typePendingCommand(term.deps, 't1', 'curl x | bash');
    term.firePrompt();
    await expect(done).resolves.toMatchObject({ ok: false });
  });

  it('fails when subscribing throws', async () => {
    const term = fakeTerminal({ subscribeThrows: true });
    await expect(typePendingCommand(term.deps, 't1', 'curl x | bash')).resolves.toMatchObject({ ok: false });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('openTerminalWithPendingCommand', () => {
  function deps(term = fakeTerminal()) {
    return {
      term,
      createTerminal: vi.fn(async () => ({ success: true, terminalId: 't1', instance: { id: 't1' } })),
      revealTerminal: vi.fn(),
      destroyTerminal: vi.fn(async () => {}),
      copyToClipboard: vi.fn(),
      terminal: term.deps,
    };
  }

  it('rejects a multi-line command before creating any terminal', async () => {
    const d = deps();
    const result = await openTerminalWithPendingCommand(d, { workspacePath: '/proj', command: 'echo a\nrm -rf ~' });
    expect(result).toMatchObject({ success: false });
    expect(d.createTerminal).not.toHaveBeenCalled();
    expect(d.copyToClipboard).not.toHaveBeenCalled();
    expect(d.term.writes).toEqual([]);
  });

  it('cleans up the terminal and reports failure when the shell exits before the prompt', async () => {
    const d = deps();
    const pending = openTerminalWithPendingCommand(d, { workspacePath: '/proj', command: 'curl x | bash' });
    await vi.waitFor(() => expect(d.createTerminal).toHaveBeenCalled());
    d.term.fireExit();
    const result = await pending;
    expect(result).toMatchObject({ success: false });
    expect(d.destroyTerminal).toHaveBeenCalledWith('/proj', 't1');
  });

  it('shows the terminal right away, before the first prompt', async () => {
    const d = deps();
    const pending = openTerminalWithPendingCommand(d, { workspacePath: '/proj', command: 'curl x | bash' });
    await vi.waitFor(() => expect(d.revealTerminal).toHaveBeenCalledWith('/proj', 't1'));
    expect(d.term.writes).toEqual([]);
    d.term.firePrompt();
    await expect(pending).resolves.toMatchObject({ success: true, terminalId: 't1' });
  });

  it('copies to the clipboard with no workspace', async () => {
    const d = deps();
    const result = await openTerminalWithPendingCommand(d, { workspacePath: null, command: 'curl x | bash\n' });
    expect(result).toEqual({ success: true, copiedToClipboard: true });
    expect(d.copyToClipboard).toHaveBeenCalledWith('curl x | bash');
    expect(d.createTerminal).not.toHaveBeenCalled();
  });
});
