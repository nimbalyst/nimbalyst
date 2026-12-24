// @vitest-environment node

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import type { ChildProcess } from 'child_process';
import { describe, expect, it, vi } from 'vitest';
import { CopilotACPProtocol } from '../CopilotACPProtocol';

function mockAgentPath(): string {
  return fileURLToPath(new URL('./fixtures/mockCopilotAcpAgent.mjs', import.meta.url));
}

function childEnv(auditPath: string): Record<string, string | null> | undefined {
  return fs.readFileSync(auditPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find((row) => row.method === 'process:env')?.params;
}

describe('CopilotACPProtocol', () => {
  it('never lets a shell API key reach the spawned agent, built env or fallback', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-acp-env-'));
    const builtAudit = path.join(tempDir, 'built.ndjson');
    const fallbackAudit = path.join(tempDir, 'fallback.ndjson');
    const saved = { openai: process.env.OPENAI_API_KEY, anthropic: process.env.ANTHROPIC_API_KEY };
    // The exact CLAUDE.md incident: unrelated keys sitting in the user's shell.
    process.env.OPENAI_API_KEY = 'sentinel-from-user-shell';
    process.env.ANTHROPIC_API_KEY = 'sentinel-from-user-shell';

    const withBuiltEnv = new CopilotACPProtocol();
    withBuiltEnv.setCommand(process.execPath, [mockAgentPath()]);
    withBuiltEnv.setProcessEnv({
      COPILOT_ACP_TEST_AUDIT_PATH: builtAudit,
      COPILOT_ACP_TEST_PASSTHROUGH: 'delivered',
      // Scrubbing must be the LAST step, so even a key handed in explicitly is
      // dropped rather than surviving as the authoritative value.
      XAI_API_KEY: 'sentinel-from-built-env',
    });

    // The provider returns null whenever it can load neither a shell env nor an
    // enhanced PATH; the protocol then falls back to `process.env`, which is
    // where an unscrubbed shell reaches the child.
    const withFallbackEnv = new CopilotACPProtocol();
    withFallbackEnv.setCommand(process.execPath, [mockAgentPath()]);
    process.env.COPILOT_ACP_TEST_AUDIT_PATH = fallbackAudit;

    try {
      await withBuiltEnv.createSession({ workspacePath: tempDir });
      await withFallbackEnv.createSession({ workspacePath: tempDir });

      // Observed inside the child, not in what the provider assembled: a test on
      // the sanitizing function's return value passes while the key still ships.
      expect(childEnv(builtAudit)).toEqual({
        OPENAI_API_KEY: null,
        ANTHROPIC_API_KEY: null,
        XAI_API_KEY: null,
        COPILOT_ACP_TEST_PASSTHROUGH: 'delivered',
      });
      expect(childEnv(fallbackAudit)).toMatchObject({
        OPENAI_API_KEY: null,
        ANTHROPIC_API_KEY: null,
      });
    } finally {
      withBuiltEnv.destroy();
      withFallbackEnv.destroy();
      delete process.env.COPILOT_ACP_TEST_AUDIT_PATH;
      process.env.OPENAI_API_KEY = saved.openai;
      process.env.ANTHROPIC_API_KEY = saved.anthropic;
      if (saved.openai === undefined) delete process.env.OPENAI_API_KEY;
      if (saved.anthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15000);

  it('sends initialize again to the new process after the CLI exits', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-acp-restart-'));
    const methodLog = path.join(tempDir, 'methods.log');
    const protocol = new CopilotACPProtocol();
    protocol.setCommand(process.execPath, [mockAgentPath()]);
    protocol.setProcessEnv({ COPILOT_ACP_TEST_METHOD_LOG: methodLog });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await protocol.createSession({ workspacePath: tempDir });

      // The CLI exits between turns (crash, update, idle shutdown).
      const child = (protocol as unknown as { process: ChildProcess }).process;
      await new Promise<void>((resolve) => { child.once('exit', () => resolve()); child.kill(); });

      await protocol.createSession({ workspacePath: tempDir });

      const byProcess = new Map<string, string[]>();
      for (const line of fs.readFileSync(methodLog, 'utf8').split('\n').filter(Boolean)) {
        const [pid, method] = line.split(' ');
        byProcess.set(pid, [...(byProcess.get(pid) ?? []), method]);
      }
      const [, secondProcess] = [...byProcess.values()];
      expect(secondProcess?.[0]).toBe('initialize');
    } finally {
      protocol.destroy();
      log.mockRestore();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15000);

  it('rejects pending sessions on a mid-request exit and initializes the replacement once for concurrent callers', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-acp-pending-'));
    const methodLog = path.join(tempDir, 'methods.log');
    const protocol = new CopilotACPProtocol();
    protocol.setCommand(process.execPath, [mockAgentPath()]);
    const create = () => protocol.createSession({ workspacePath: tempDir });
    try {
      protocol.setProcessEnv({ COPILOT_ACP_TEST_EXIT_ON: 'session/new' });
      await expect(create()).rejects.toThrow('Copilot process exited');

      protocol.setProcessEnv({ COPILOT_ACP_TEST_METHOD_LOG: methodLog });
      await Promise.all([create(), create()]);
      await create();
      const methods = fs.readFileSync(methodLog, 'utf8').trim().split('\n').map(line => line.split(' ')[1]);
      expect(methods).toEqual(['initialize', 'session/new', 'session/new', 'session/new']);
    } finally {
      protocol.destroy();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15000);

  it('ends the prompt stream with an error when the child exits before replying', async () => {
    const protocol = new CopilotACPProtocol();
    protocol.setCommand(process.execPath, [mockAgentPath()]);
    protocol.setProcessEnv({ COPILOT_ACP_TEST_EXIT_ON: 'session/prompt' });
    try {
      const session = await protocol.createSession({ workspacePath: os.tmpdir() });
      const events = [];
      for await (const event of protocol.sendMessage(session, { content: 'hello' })) events.push(event);
      expect(events).toEqual([{ type: 'error', error: expect.stringContaining('Copilot process exited') }]);
    } finally {
      protocol.destroy();
    }
  }, 15000);

  it('stops logging about the child once destroy() has killed it', async () => {
    const protocol = new CopilotACPProtocol();
    protocol.setCommand(process.execPath, [mockAgentPath()]);
    await protocol.createSession({ workspacePath: os.tmpdir() });

    // destroy() returns before SIGTERM lands. Anything still listening for the
    // child's exit then fires after the caller has moved on; in a test file
    // that is after the file finished, which vitest reports as an unhandled
    // error when the worker is already closing its rpc.
    const child = (protocol as unknown as { process: ChildProcess }).process;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      protocol.destroy();
      await exited;
      expect(log.mock.calls.map((call) => call.join(' '))).not.toContainEqual(
        expect.stringContaining('[COPILOT-ACP] Process exited'),
      );
    } finally {
      log.mockRestore();
    }
  }, 15000);
});
