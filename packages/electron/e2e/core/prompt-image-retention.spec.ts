import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { copyFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { createTempWorkspace, launchElectronApp, waitForAppReady } from '../helpers';

const prompt = 'Compare this screenshot with the PDF.';
const pdfUrl = 'data:application/pdf;base64,JVBERi0xLjQK';

async function invoke(page: Page, channel: string, ...args: unknown[]) {
  return page.evaluate(({ channel, args }) => window.electronAPI.invoke(channel, ...args), { channel, args });
}

test('one-time cleanup removes the old prompt image and keeps the conversation and automatic policy', async () => {
  test.setTimeout(90_000);
  const workspace = await createTempWorkspace();
  const profile = await createTempWorkspace();
  const originalPath = path.join(workspace, 'screen.png');
  await copyFile(path.resolve(__dirname, '../../icon.png'), originalPath);
  const original = await readFile(originalPath);
  const imageUrl = 'data:image/png;base64,' + original.toString('base64');
  let app: ElectronApplication | undefined;
  try {
    app = await launchElectronApp({
      workspace,
      preserveTestDatabase: true,
      env: { NIMBALYST_USER_DATA_DIR: profile, NIMBALYST_USER_DATA_PATH: profile, NIMBALYST_CDP_PORT: '0' },
    });
    const page = await app.firstWindow();
    await waitForAppReady(page);
    const sessionId = randomUUID();
    expect(await invoke(page, 'sessions:create', {
      session: { id: sessionId, title: 'Prompt image cleanup fixture', provider: 'claude-code' }, workspaceId: workspace,
    })).toMatchObject({ success: true });
    const metadata = {
      role: 'user',
      attachments: [
        { id: 'screenshot', type: 'image', filename: 'screen.png', filepath: imageUrl, mimeType: 'image/png', size: original.byteLength, addedAt: 1 },
        { id: 'local', type: 'image', filename: 'screen.png', filepath: originalPath, thumbnail: imageUrl, mimeType: 'image/png', size: original.byteLength, addedAt: 1 },
        { id: 'pdf', type: 'pdf', filename: 'notes.pdf', filepath: pdfUrl, mimeType: 'application/pdf', size: 9, addedAt: 1 },
      ],
    };
    const insert = (date: Date) => invoke(page, 'test:query-db',
      `INSERT INTO ai_agent_messages (session_id, source, direction, content, metadata, created_at, message_kind)
       VALUES ($1, 'claude-code', 'input', $2, $3, $4, 'user') RETURNING id`,
      [sessionId, JSON.stringify({ prompt }), JSON.stringify(metadata), date.toISOString()]);
    const oldDate = new Date(Date.now() - 365 * 86_400_000);
    const old = await insert(oldDate);
    const recent = await insert(new Date());
    expect(old.rows).toHaveLength(1);
    expect(recent.rows).toHaveLength(1);
    const importedPrompt = 'Describe the imported screenshot.';
    const imported = {
      type: 'user', message: { role: 'user', content: [
        { type: 'text', text: importedPrompt },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: original.toString('base64') } },
      ] },
    };
    await invoke(page, 'test:query-db',
      `INSERT INTO ai_agent_messages (session_id, source, direction, content, created_at)
       VALUES ($1, 'claude-code', 'output', $2, $3)`, [sessionId, JSON.stringify(imported), oldDate.toISOString()]);
    const readImportedTurn = async () => {
      const messages = await invoke(page, 'transcript:get-tail-messages', sessionId, 10);
      return messages.find((m: { text?: string }) => m.text === importedPrompt);
    };
    expect(await readImportedTurn()).toMatchObject({ attachments: [expect.objectContaining({ filepath: imageUrl })] });

    const windowHandle = await app.browserWindow(page);
    await windowHandle.evaluate(win => win.webContents.send('set-content-mode', 'settings'));
    await page.getByRole('button', { name: 'Application', exact: true }).click();
    await page.getByTestId('settings-route-storage').click();
    const policy = page.getByLabel('Keep prompt images');
    await expect(policy).toBeEnabled();
    await expect(policy).toHaveValue('0');
    await page.getByRole('button', { name: 'Estimate', exact: true }).click();
    await page.getByRole('button', { name: /^Remove 1 image/ }).click();
    await page.getByRole('button', { name: 'Remove images', exact: true }).click();
    await expect(page.getByText(/^Removed 1 image/)).toBeVisible();
    const result = await invoke(page, 'test:query-db',
      'SELECT content, metadata FROM ai_agent_messages WHERE session_id=$1 ORDER BY id', [sessionId]);
    expect(result.rows).toHaveLength(3);
    expect(JSON.stringify(result.rows[0])).toContain(prompt);
    expect(JSON.stringify(result.rows[0])).toContain(pdfUrl);
    const oldMetadata = result.rows[0].metadata;
    expect(typeof oldMetadata === 'string' ? JSON.parse(oldMetadata) : oldMetadata).toMatchObject({
      attachments: expect.arrayContaining([expect.objectContaining({ id: 'local', filepath: originalPath })]),
    });
    expect(JSON.stringify(result.rows[0])).not.toContain(imageUrl);
    expect(JSON.stringify(result.rows[1])).toContain(imageUrl);
    expect(await readImportedTurn()).toMatchObject({
      attachments: [expect.objectContaining({ filepath: '', imageBytesRemovedAt: expect.any(String) })],
    });
    expect((await invoke(page, 'database:maintenance:get')).settings.promptImageRetentionDays).toBe(0);
    expect(await readFile(originalPath)).toEqual(original);

    await page.getByRole('button', { name: 'Compact database', exact: true }).click();
    await page.getByRole('button', { name: 'Compact', exact: true }).click();
    await expect(page.getByTestId('compact-result')).toContainText('On disk');
  } finally {
    await app?.close();
    await Promise.all([workspace, profile].map(dir => rm(dir, { recursive: true, force: true })));
  }
});
