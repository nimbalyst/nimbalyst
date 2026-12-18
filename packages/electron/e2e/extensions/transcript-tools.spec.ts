import { expect, test, type ElectronApplication } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createTempWorkspace, launchElectronApp, waitForAppReady } from '../helpers';
import { createTestSession, insertMessage, insertUserPrompt } from '../utils/interactivePromptTestHelpers';
import { dismissAPIKeyDialog, switchToAgentMode } from '../utils/testHelpers';

const shortName = 'transcript-tools-fixture';
let app: ElectronApplication;
let workspace: string;

test.beforeAll(async () => {
  workspace = await createTempWorkspace();
  await fs.writeFile(path.join(workspace, 'README.md'), '# Transcript tools\n');
  const extensions = path.join(workspace, 'test-extensions');
  await fs.mkdir(extensions);
  await fs.cp(path.join(__dirname, '../_fixtures/transcript-tools'), path.join(extensions, shortName), { recursive: true });
  app = await launchElectronApp({ workspace, recordVideo: false, env: { NIMBALYST_E2E_EXTENSIONS_DIR: extensions } });
});

test.afterAll(async () => {
  await app?.close();
  if (workspace) await fs.rm(workspace, { recursive: true, force: true });
});

test('renders an extension tool widget and returns the submitted answer through MCP', async () => {
  const page = await app.firstWindow();
  await waitForAppReady(page);
  await dismissAPIKeyDialog(page);
  await switchToAgentMode(page);
  const otherSessionId = await createTestSession(page, workspace, { title: 'Other Test Session' });
  const sessionId = await createTestSession(page, workspace, { title: 'Test Session Extension Tools' });
  await insertUserPrompt(page, sessionId, 'Inspect the first label and ask about the second.');

  // Stand in for the provider stream, while calls and replies travel through the real MCP endpoint.
  const callNames = ['inspect', 'choose'] as const;
  const toolName = (name: typeof callNames[number]) => `${shortName}_${name}`;
  const callId = (name: typeof callNames[number]) => `toolu_fixture_${name}`;
  const widgetText = 'The first label was selected.';
  await insertMessage(page, sessionId, 'output', JSON.stringify({
    type: 'assistant',
    message: { id: 'msg-fixture-tools', content: callNames.map(name => ({
      type: 'tool_use', id: callId(name), name: `mcp__nimbalyst-${shortName}__${toolName(name)}`,
      input: name === 'inspect'
        ? { label: 'first', action: { type: 'button', label: 'Send selection', message: widgetText } }
        : { label: 'second' },
    })) },
  }), { source: 'claude-code' });
  await insertMessage(page, sessionId, 'output', JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId('inspect'), content: 'Inspected first' }] },
  }), { source: 'claude-code' });
  await page.locator(`#session-list-item-${sessionId}`).click();

  const { port, token } = await page.evaluate(async () => {
    const api = (window as any).electronAPI;
    const [portResult, tokenResult] = await Promise.all([api.invoke('mcp:get-server-port'), api.invoke('mcp:get-auth-token')]);
    return { port: portResult.port, token: tokenResult.token };
  });
  expect(port).toBeGreaterThan(0);
  expect(token).toBeTruthy();

  const url = new URL(`http://127.0.0.1:${port}/mcp/ext/${shortName}`);
  url.search = new URLSearchParams({ sessionId, workspacePath: workspace }).toString();
  const transport = new SSEClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  const client = new Client({ name: 'transcript-tools-e2e', version: '1.0.0' });
  await client.connect(transport);
  try {
    await expect.poll(async () => (await client.listTools()).tools.map(tool => tool.name)).toContain(toolName('choose'));
    const inspect = await client.callTool({ name: toolName('inspect'), arguments: { label: 'first' } });
    expect(inspect.content).toEqual([{ type: 'text', text: 'Inspected first' }]);
    await expect(page.getByTestId('fixture-inspect-widget')).toHaveText('Inspected first');

    // Keep the response observable even if the widget never renders.
    const answerPromise = client.callTool({
      name: toolName('choose'), arguments: { label: 'second' }, _meta: { 'claudecode/toolUseId': callId('choose') },
    }, undefined, { timeout: 12_000 }).then(result => ({ result }), (error: unknown) => ({ error }));
    const approve = page.getByRole('button', { name: 'Approve second', exact: true });
    await Promise.race([
      expect(approve).toBeEnabled({ timeout: 5_000 }),
      answerPromise.then(answer => {
        if ('error' in answer) throw answer.error;
        throw new Error(`Interactive call returned before a submission: ${JSON.stringify(answer.result.content)}`);
      }),
    ]);
    const extensionId = `com.nimbalyst.${shortName}`;
    await page.getByRole('button', { name: /^Choose Agent right panel:/ }).click();
    const inspectorOption = page.getByTestId('window-top-bar-right-pane-menu')
      .locator(`[data-option-id="ext:${extensionId}:inspector"]`);
    await expect(inspectorOption).toHaveText(/Fixture inspector/, { timeout: 4_000 });
    await inspectorOption.click();
    const panel = page.locator(`[data-session-id="${sessionId}"][data-workspace-path]`);
    await expect(panel).toHaveAttribute('data-workspace-path', workspace);
    await panel.getByRole('button', { name: 'Send from inspector' }).click();
    const panelPrompt = page.locator('.prompt-queue-item').filter({ hasText: 'The inspector sent this message.' });
    await expect(panelPrompt.getByText(`From ${extensionId} panel`, { exact: true })).toBeVisible();
    const otherPending = await page.evaluate(async (other) =>
      window.electronAPI.invoke('ai:listPendingPrompts', other), otherSessionId);
    expect(otherPending).toEqual([]);
    await panelPrompt.getByTitle('Cancel this prompt').click();
    await expect(panelPrompt).toHaveCount(0);

    const send = page.getByRole('button', { name: 'Send selection', exact: true });
    await expect(send).toHaveAttribute('data-live', 'false');
    await send.click();
    const queued = page.locator('.prompt-queue-item').filter({ hasText: widgetText });
    await expect(queued.getByText(`From ${extensionId} widget`, { exact: true })).toBeVisible({ timeout: 4_000 });
    const queues = await page.evaluate(async ([target, other]) => {
      const api = (window as any).electronAPI;
      return await Promise.all([target, other].map(id => api.invoke('ai:listPendingPrompts', id)));
    }, [sessionId, otherSessionId]);
    expect(queues[0]).toEqual([expect.objectContaining({
      prompt: widgetText,
      widgetSender: { extensionId },
    })]);
    expect(queues[1]).toEqual([]);
    // Leave the synthetic MCP turn free to finish without starting a real model turn.
    await queued.getByTitle('Cancel this prompt').click();
    await approve.click({ timeout: 5_000 });
    const answer = await answerPromise;
    if ('error' in answer) throw answer.error;
    expect(answer.result.isError).toBeFalsy();
    expect(answer.result.content).toEqual([{ type: 'text', text: expect.any(String) }]);
    const [content] = answer.result.content as Array<{ text: string }>;
    expect(JSON.parse(content.text)).toEqual({ choice: 'approved' });
  } finally {
    await client.close();
  }
});
