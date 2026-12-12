// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activate, aiTools } from '../index';
import { parseAutomationStatus } from '../frontmatter/parser';

function automationFile(): string {
  return `---
automationStatus:
  id: codex-scout
  title: Codex Scout
  enabled: true
  schedule:
    type: daily
    time: "09:00"
  output:
    mode: new-file
    location: nimbalyst-local/automations/codex-scout/
    fileNameTemplate: "{{date}}-output.md"
  provider: openai-codex
  model: openai-codex:gpt-5.6-sol
  runCount: 0
---

Run the scout.
`;
}

function makeHarness(initial: Array<[string, string]> = []) {
  const files = new Map(initial);
  return {
    files,
    ui: { showInfo: vi.fn(), showWarning: vi.fn(), showError: vi.fn() },
    filesystem: {
      readFile: async (filePath: string) => {
        const content = files.get(filePath);
        if (content === undefined) throw new Error(`ENOENT: ${filePath}`);
        return content;
      },
      writeFile: async (filePath: string, content: string) => {
        files.set(filePath, content);
      },
      fileExists: async (filePath: string) => files.has(filePath),
      findFiles: async () => [...files.keys()].filter((p) => p.startsWith('/ws/p/nimbalyst-local/automations/') && p.endsWith('.md')),
    },
  };
}

describe('automation execution', () => {
  const disposables: Array<{ dispose: () => void }> = [];

  afterEach(() => {
    for (const disposable of disposables.splice(0)) disposable.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('resolves Latest Astra on every run without pinning the definition or falling back to another family', async () => {
    const path = '/ws/p/nimbalyst-local/automations/codex-scout.md';
    const alias = 'openai-codex:astra-latest';
    const harness = makeHarness([[path, automationFile().replace('openai-codex:gpt-5.6-sol', alias)]]);
    const catalog = (ids: string[]) => ({
      success: true,
      grouped: { 'openai-codex': ids.map(id => ({ id: 'openai-codex:' + id })) },
    });
    const aiGetModels = vi.fn()
      .mockResolvedValueOnce(catalog(['gpt-6-astra', 'gpt-6.3-astra', 'gpt-7-luna']))
      .mockResolvedValueOnce(catalog(['gpt-6.9-astra', 'gpt-6.10-astra', 'gpt-7-astra-preview']))
      .mockResolvedValueOnce(catalog(['gpt-7-luna']));
    vi.stubGlobal('window', { electronAPI: { aiGetModels } });
    const sendPrompt = vi.fn().mockResolvedValue({ sessionId: 's1', response: 'done' });
    await activate({ services: { ...harness, ai: { sendPrompt } }, subscriptions: disposables });
    const run = () => aiTools.find(t => t.name === 'automations.run')!.handler({ id: path }, { workspacePath: '/ws/p' } as never);

    await run();
    await run();
    expect(sendPrompt.mock.calls.map(([options]) => options.model)).toEqual([
      'openai-codex:gpt-6.3-astra', 'openai-codex:gpt-6.10-astra',
    ]);
    expect(parseAutomationStatus(harness.files.get(path)!)?.model).toBe(alias);
    expect((await run()).success).toBe(false);
    expect(sendPrompt).toHaveBeenCalledTimes(2);
  });

  it('writes append output to the configured file name instead of always output.md', async () => {
    // #1351: fileNameTemplate was read only in new-file mode, so an append
    // automation silently logged to output.md whatever its frontmatter said.
    const path = '/ws/p/nimbalyst-local/automations/poller.md';
    const harness = makeHarness([[path, `---
automationStatus:
  id: poller
  title: Poller
  enabled: true
  schedule:
    type: daily
    time: "09:00"
  output:
    mode: append
    location: nimbalyst-local/automations/poller/
    fileNameTemplate: "{{id}}-log.md"
  runCount: 0
---

Poll.
`]]);
    const sendPrompt = vi.fn().mockResolvedValue({ sessionId: 's1', response: 'all quiet' });

    await activate({ services: { filesystem: harness.filesystem, ui: harness.ui, ai: { sendPrompt } }, subscriptions: disposables });
    await aiTools.find((t) => t.name === 'automations.run')!.handler({ id: 'poller' }, { workspacePath: '/ws/p' } as never);

    expect(harness.files.get('/ws/p/nimbalyst-local/automations/poller/poller-log.md')).toContain('all quiet');
    expect(harness.files.has('/ws/p/nimbalyst-local/automations/poller/output.md')).toBe(false);
  });

  it('keeps the report the agent wrote instead of overwriting it with the final message', async () => {
    // new-file mode wrote `# Title - date` + the agent's final assistant
    // text over the output path unconditionally. When the prompt told the agent
    // to Write its report to that same path, every run replaced a real report
    // with session narration ("Report written to <that same path>").
    const path = '/ws/p/nimbalyst-local/automations/research.md';
    const harness = makeHarness([[path, `---
automationStatus:
  id: research
  title: Research
  enabled: true
  schedule:
    type: daily
    time: "09:00"
  output:
    mode: new-file
    location: nimbalyst-local/automations/research/
    fileNameTemplate: "{{date}}-research.md"
  runCount: 0
---

Write your report to the output directory.
`]]);
    const today = new Date().toISOString().split('T')[0];
    const outputPath = `/ws/p/nimbalyst-local/automations/research/${today}-research.md`;
    const report = '# Product Research\n\n## TL;DR\n- Grok 4.6 released\n';
    const sendPrompt = vi.fn().mockImplementation(async () => {
      harness.files.set(outputPath, report);
      return { sessionId: 's1', response: `I'll start by reading the previous output...Report written to ${outputPath}.` };
    });

    await activate({ services: { filesystem: harness.filesystem, ui: harness.ui, ai: { sendPrompt } }, subscriptions: disposables });
    await aiTools.find((t) => t.name === 'automations.run')!.handler({ id: 'research' }, { workspacePath: '/ws/p' } as never);

    expect(harness.files.get(outputPath)).toBe(report);
    expect(harness.ui.showWarning).toHaveBeenCalledWith(expect.stringContaining(outputPath));

    // The run is still recorded, and says the agent's file was kept.
    const history = JSON.parse(harness.files.get('/ws/p/nimbalyst-local/automations/research/history.json')!);
    expect(history).toEqual([
      expect.objectContaining({ status: 'success', outputFile: outputPath, outputWrittenByAgent: true }),
    ]);
  });

  it('still overwrites its own previous output in replace mode when the agent wrote nothing', async () => {
    // The guard above must not freeze replace mode, whose whole contract is to
    // overwrite the same file every run.
    const path = '/ws/p/nimbalyst-local/automations/status.md';
    const outputPath = '/ws/p/nimbalyst-local/automations/status/latest.md';
    const harness = makeHarness([
      [path, `---
automationStatus:
  id: status
  title: Status
  enabled: true
  schedule:
    type: daily
    time: "09:00"
  output:
    mode: replace
    location: nimbalyst-local/automations/status/
    fileNameTemplate: latest.md
  runCount: 0
---

Report status.
`],
      [outputPath, '# Status\n\n*Last updated: yesterday*\n\nstale reading\n'],
    ]);
    const sendPrompt = vi.fn().mockResolvedValue({ sessionId: 's1', response: 'fresh reading' });

    await activate({ services: { filesystem: harness.filesystem, ui: harness.ui, ai: { sendPrompt } }, subscriptions: disposables });
    await aiTools.find((t) => t.name === 'automations.run')!.handler({ id: 'status' }, { workspacePath: '/ws/p' } as never);

    expect(harness.files.get(outputPath)).toContain('fresh reading');
    expect(harness.files.get(outputPath)).not.toContain('stale reading');
    expect(harness.ui.showWarning).not.toHaveBeenCalled();
  });

  it('creates a disabled automation by default and says so, without inventing a file name template', async () => {
    const harness = makeHarness();
    await activate({ services: { filesystem: harness.filesystem, ui: harness.ui }, subscriptions: disposables });
    const createTool = aiTools.find((t) => t.name === 'automations.create')!;
    const context = { workspacePath: '/ws/p', extensionContext: { services: { filesystem: harness.filesystem } } } as never;

    const result = await createTool.handler(
      { id: 'quiet', title: 'Quiet: poller', prompt: 'Check.', schedule_type: 'interval', interval_minutes: 5, output_mode: 'append' },
      context,
    );

    expect(result).toEqual(expect.objectContaining({ success: true }));
    expect((result as { message: string }).message).toContain('DISABLED');

    // A colon in the title must not break the YAML the automation parses from.
    const status = parseAutomationStatus(harness.files.get('/ws/p/nimbalyst-local/automations/quiet.md')!);
    expect(status).toEqual(expect.objectContaining({ title: 'Quiet: poller', enabled: false }));
    expect(status?.output.fileNameTemplate).toBeUndefined();
  });

  it('creates an enabled automation with the requested output location and file name', async () => {
    const harness = makeHarness();
    await activate({ services: { filesystem: harness.filesystem, ui: harness.ui }, subscriptions: disposables });
    const createTool = aiTools.find((t) => t.name === 'automations.create')!;
    const context = { workspacePath: '/ws/p', extensionContext: { services: { filesystem: harness.filesystem } } } as never;

    const result = await createTool.handler(
      {
        id: 'digest',
        title: 'Digest',
        prompt: 'Summarize.',
        output_location: 'reports/digest',
        output_file_name: 'latest.md',
        output_mode: 'replace',
        enabled: true,
      },
      context,
    );

    expect((result as { message: string }).message).toContain('enabled');
    const status = parseAutomationStatus(harness.files.get('/ws/p/nimbalyst-local/automations/digest.md')!);
    expect(status).toEqual(expect.objectContaining({ enabled: true }));
    expect(status?.output).toEqual(expect.objectContaining({
      location: 'reports/digest/',
      fileNameTemplate: 'latest.md',
    }));
  });

  it('starts the session in the project that owns the automation file, not the active project', async () => {
    // #1299: sendPrompt named no project, so main used whichever rail project
    // was active when the timer fired, while output still went to the owner.
    const path = '/Users/me/project-b/nimbalyst-local/automations/codex-scout.md';
    const files = new Map([[path, automationFile()]]);
    const sendPrompt = vi.fn().mockResolvedValue({ sessionId: 's1', response: 'done' });
    const ui = { showInfo: vi.fn(), showWarning: vi.fn(), showError: vi.fn() };
    const filesystem = {
      readFile: async (filePath: string) => {
        const content = files.get(filePath);
        if (content === undefined) throw new Error(`ENOENT: ${filePath}`);
        return content;
      },
      writeFile: async (filePath: string, content: string) => {
        files.set(filePath, content);
      },
      fileExists: async (filePath: string) => files.has(filePath),
      findFiles: async () => [path],
    };

    await activate({ services: { filesystem, ui, ai: { sendPrompt } }, subscriptions: disposables });
    const runTool = aiTools.find((tool) => tool.name === 'automations.run');
    await runTool!.handler({ id: path }, { workspacePath: '/Users/me/project-b' } as never);

    expect(sendPrompt).toHaveBeenCalledWith(expect.objectContaining({
      workspacePath: '/Users/me/project-b',
    }));
  });

  describe('with several projects open in the window (#1299)', () => {
    const fileA = '/ws/a/nimbalyst-local/automations/codex-scout.md';
    const fileB = '/ws/b/nimbalyst-local/automations/codex-scout.md';

    function railHarness() {
      const files = new Map([[fileA, automationFile()], [fileB, automationFile()]]);
      const filesystem = {
        readFile: async (filePath: string) => {
          const content = files.get(filePath);
          if (content === undefined) throw new Error(`ENOENT: ${filePath}`);
          return content;
        },
        writeFile: async (filePath: string, content: string) => {
          files.set(filePath, content);
        },
        fileExists: async (filePath: string) => files.has(filePath),
        // Without a root the host searches only the window's first project.
        findFiles: async (_pattern: string, rootDir?: string) =>
          [...files.keys()].filter((p) => p.startsWith(`${rootDir ?? '/ws/a'}/nimbalyst-local/automations/`) && p.endsWith('.md')),
        listProjectPaths: async () => ['/ws/a', '/ws/b'],
      };
      const ui = { showInfo: vi.fn(), showWarning: vi.fn(), showError: vi.fn() };
      return { files, filesystem, ui };
    }

    it('runs a second project\'s automation in that project and writes its output and history there', async () => {
      const { files, filesystem, ui } = railHarness();
      const sendPrompt = vi.fn().mockResolvedValue({ sessionId: 's1', response: 'done' });
      await activate({ services: { filesystem, ui, ai: { sendPrompt } }, subscriptions: disposables });

      const runTool = aiTools.find((tool) => tool.name === 'automations.run')!;
      const result = await runTool.handler({ id: 'codex-scout' }, { workspacePath: '/ws/b' } as never);

      expect(result.success).toBe(true);
      expect(sendPrompt).toHaveBeenCalledWith(expect.objectContaining({ workspacePath: '/ws/b' }));
      expect(files.has('/ws/b/nimbalyst-local/automations/codex-scout/history.json')).toBe(true);
      expect([...files.keys()].some((p) => p.startsWith('/ws/b/nimbalyst-local/automations/codex-scout/') && p.endsWith('-output.md'))).toBe(true);
      expect([...files.keys()].some((p) => !p.startsWith('/ws/'))).toBe(false);
      expect(parseAutomationStatus(files.get(fileA)!)?.runCount).toBe(0);
    });

    it('refuses to run a bare id when the call names no project', async () => {
      const { filesystem, ui } = railHarness();
      const sendPrompt = vi.fn();
      await activate({ services: { filesystem, ui, ai: { sendPrompt } }, subscriptions: disposables });

      const runTool = aiTools.find((tool) => tool.name === 'automations.run')!;
      const result = await runTool.handler({ id: 'codex-scout' }, {} as never);

      expect(result.success).toBe(false);
      expect(sendPrompt).not.toHaveBeenCalled();
    });

    it('lists only the calling session\'s project', async () => {
      const { filesystem, ui } = railHarness();
      await activate({ services: { filesystem, ui }, subscriptions: disposables });

      const listTool = aiTools.find((tool) => tool.name === 'automations.list')!;
      const result = await listTool.handler({}, { workspacePath: '/ws/b' } as never);

      expect(result).toEqual(expect.objectContaining({ message: expect.stringContaining('Found 1 automation(s)') }));
    });
  });

  it('records a Codex prompt rejection as an error while preserving the failure output', async () => {
    const path = '/ws/p/nimbalyst-local/automations/codex-scout.md';
    const files = new Map([[path, automationFile()]]);
    const sendPrompt = vi.fn().mockRejectedValue(
      new Error('API key not configured for provider openai-codex.'),
    );
    const ui = { showInfo: vi.fn(), showWarning: vi.fn(), showError: vi.fn() };
    const filesystem = {
      readFile: async (filePath: string) => {
        const content = files.get(filePath);
        if (content === undefined) throw new Error(`ENOENT: ${filePath}`);
        return content;
      },
      writeFile: async (filePath: string, content: string) => {
        files.set(filePath, content);
      },
      fileExists: async (filePath: string) => files.has(filePath),
      findFiles: async () => [path],
    };

    await activate({ services: { filesystem, ui, ai: { sendPrompt } }, subscriptions: disposables });

    const runTool = aiTools.find((tool) => tool.name === 'automations.run');
    expect(runTool).toBeDefined();
    const result = await runTool!.handler({ id: 'codex-scout' }, { workspacePath: '/ws/p' } as never);

    expect(sendPrompt).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'openai-codex',
      model: 'openai-codex:gpt-5.6-sol',
    }));
    expect(result).toEqual({
      success: false,
      error: 'API key not configured for provider openai-codex.',
    });

    const status = parseAutomationStatus(files.get(path)!);
    expect(status).toEqual(expect.objectContaining({
      lastRunStatus: 'error',
      lastRunError: 'API key not configured for provider openai-codex.',
      runCount: 0,
    }));

    const history = JSON.parse(files.get('/ws/p/nimbalyst-local/automations/codex-scout/history.json')!);
    expect(history).toEqual([
      expect.objectContaining({
        status: 'error',
        error: 'API key not configured for provider openai-codex.',
      }),
    ]);

    const output = [...files.entries()].find(([filePath]) => filePath.endsWith('-output.md'))?.[1];
    expect(output).toContain('API key not configured for provider openai-codex.');
    expect(ui.showError).toHaveBeenCalledWith(
      'Automation "Codex Scout" failed: API key not configured for provider openai-codex.',
    );
  });
});
