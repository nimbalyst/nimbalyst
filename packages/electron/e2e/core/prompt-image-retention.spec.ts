import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createTempWorkspace, launchElectronApp, waitForAppReady } from '../helpers';

const prompt = 'Compare this screenshot with the PDF.';
const pdfUrl = 'data:application/pdf;base64,JVBERi0xLjQK';

async function invoke(page: Page, channel: string, ...args: unknown[]) {
  return page.evaluate(({ channel, args }) => window.electronAPI.invoke(channel, ...args), { channel, args });
}

test('storage cleanup separates screenshots, tool results, tool metadata and prompts', async () => {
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

    // Within the normal 30-day automatic window, but eligible for a seven-day manual cleanup.
    const outputDate = new Date(Date.now() - 15 * 86_400_000).toISOString();
    const toolInput = { command: 'echo ' + 'hello'.repeat(500) };
    const call = {
      type: 'assistant', message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'call-1', name: 'Bash', input: toolInput },
      ] },
      wire_tool_inputs: { 'call-1': toolInput },
    };
    const output = 'saved output '.repeat(1024);
    const toolResult = {
      type: 'user', message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'call-1', content: [
          { type: 'text', text: output }, imported.message.content[1],
        ] },
      ] },
    };
    // The provider also records human answers in tool result rows.
    const answers = { draft: 'Keep my answer. '.repeat(250) };
    const answer = {
      type: 'user', tool_use_result: { answers }, message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'question', content: JSON.stringify({ answers }) },
      ] },
    };
    for (const chunk of [call, toolResult, answer]) {
      await invoke(page, 'test:query-db',
        `INSERT INTO ai_agent_messages (session_id, source, direction, content, created_at, message_kind)
         VALUES ($1, 'claude-code', 'output', $2, $3, 'tool')`, [sessionId, JSON.stringify(chunk), outputDate]);
    }
    const readTools = async () => {
      const { rows } = await invoke(page, 'test:query-db',
        'SELECT content FROM ai_agent_messages WHERE session_id=$1 AND created_at=$2 ORDER BY id', [sessionId, outputDate]);
      return rows.map(({ content }: { content: string }) => typeof content === 'string' ? JSON.parse(content) : content);
    };

    // Create a historical copy only after launch so it can't influence migration.
    const legacy = path.join(profile, 'db-backups', 'pglite-db.backup-oldest');
    await mkdir(legacy, { recursive: true });
    await writeFile(path.join(legacy, 'fixture'), Buffer.alloc(3_000_000));
    const footprint = await invoke(page, 'database:storageFiles');
    expect(footprint).toMatchObject({ success: true, partial: false });
    const sum = (rows: Array<{ bytes: number }>) => rows.reduce((n, row) => n + row.bytes, 0);
    expect(footprint.totalBytes).toBe(sum(footprint.files));
    expect(footprint.files).toContainEqual(expect.objectContaining({ kind: 'legacy', bytes: 3_000_000 }));
    expect(footprint.files).toContainEqual(expect.objectContaining({
      kind: 'database', bytes: (await stat(path.join(profile, 'sqlite-db/nimbalyst.sqlite'))).size,
    }));

    const windowHandle = await app.browserWindow(page);
    await windowHandle.evaluate(win => win.webContents.send('set-content-mode', 'settings'));
    await page.getByRole('button', { name: 'Application', exact: true }).click();
    await page.getByTestId('settings-route-storage').click();
    const policy = page.getByLabel('Keep prompt images');
    await expect(policy).toBeEnabled();
    await expect(policy).toHaveValue('0');
    await expect(page.getByTestId('storage-summary-database')).toContainText(/KB|MB|GB/);
    await expect(page.getByTestId('storage-total')).toContainText(/MB|GB/);
    await expect(page.getByTestId('storage-part-legacy')).toContainText('3.0 MB');
    await page.getByTestId('storage-analyze').click();
    await expect(page.getByTestId('storage-analysis')).toBeVisible();
    const breakdown = page.getByTestId('storage-message-breakdown');
    for (const label of ['Prompt images', 'Tool result images', 'Tool calls', 'Tool results']) {
      await expect(breakdown).toContainText(label);
    }
    const measured = await invoke(page, 'database:storageAnalysis');
    expect(measured.success).toBe(true);
    expect(sum(measured.groups)).toBe(measured.databaseBytes);
    const totals = await invoke(page, 'test:query-db',
      `SELECT count(*) AS n, sum(octet_length(content) + coalesce(octet_length(metadata), 0)
        + coalesce(octet_length(searchable_text), 0)) AS bytes FROM ai_agent_messages`);
    expect(measured.messageCount).toBe(Number(totals.rows[0].n));
    expect(sum(measured.messages)).toBe(Number(totals.rows[0].bytes));
    await expect.poll(() => invoke(page, 'database:storageAnalysisProgress')).toMatchObject({ success: true, stage: 'idle' });
    const clean = async (category: string) => {
      await page.getByTestId('storage-cleanup-category-' + category).click();
      await page.getByTestId('storage-cleanup-age').selectOption('7');
      await page.getByTestId('storage-cleanup-estimate').click();
      await expect(page.getByTestId('storage-cleanup-preview')).toContainText(/KB|MB/);
      const remove = page.getByTestId('storage-cleanup-run');
      const label = category.endsWith('Images') ? 'Remove images' : await remove.innerText();
      await remove.click();
      await page.getByRole('button', { name: label, exact: true })
        .and(page.locator('button:not([data-testid="storage-cleanup-run"])')).click();
      const result = page.getByTestId('storage-cleanup-result');
      await expect(result).toBeVisible();
      if (category === 'toolOutputs') await expect(result).toContainText('1 tool result');
      if (category === 'toolMetadata') await expect(result).toContainText('1 message');
    };
    await clean('outputImages');
    const updated = await invoke(page, 'database:storageFiles');
    const backups = updated.files.filter((file: { kind: string }) => file.kind === 'backup');
    expect(backups).toContainEqual(expect.objectContaining({
      bytes: (await stat(path.join(profile, 'sqlite-db.backups/nimbalyst.backup-current.sqlite'))).size,
    }));
    await expect(page.getByTestId('storage-backup-row')).toHaveCount(backups.length);
    await expect(page.getByTestId('storage-analysis-stale')).toBeVisible();
    const [untouchedCall, imageCleaned] = await readTools();
    expect(untouchedCall).toEqual(call);
    expect(JSON.stringify(imageCleaned)).not.toContain(original.toString('base64'));
    expect(imageCleaned.message.content[0].content[0].text).toEqual(output);
    expect(await readImportedTurn()).toMatchObject({ attachments: [expect.objectContaining({ filepath: imageUrl })] });
    await clean('toolOutputs');
    const [afterOutput, outputCleaned, retainedAnswer] = await readTools();
    expect(retainedAnswer).toEqual(answer);
    expect(afterOutput).toEqual(call);
    expect(JSON.stringify(outputCleaned)).not.toContain(output);
    expect(outputCleaned.message.content[0].tool_use_id).toBe('call-1');
    await clean('toolMetadata');
    const [trimmedCall] = await readTools();
    expect(trimmedCall.message).toEqual(call.message);
    expect(trimmedCall.wire_tool_inputs).toBeUndefined();
    await clean('promptImages');
    const result = await invoke(page, 'test:query-db',
      'SELECT content, metadata FROM ai_agent_messages WHERE session_id=$1 ORDER BY id', [sessionId]);
    expect(result.rows).toHaveLength(6);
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
    expect((await invoke(page, 'database:maintenance:get')).settings).toMatchObject({
      promptImageRetentionDays: 0, toolOutputRetentionDays: 30,
    });
    expect(await readFile(originalPath)).toEqual(original);

    await page.getByRole('button', { name: 'Compact database', exact: true }).click();
    await page.getByRole('button', { name: 'Compact', exact: true }).click();
    await expect(page.getByTestId('compact-result')).toContainText('On disk');
  } finally {
    await app?.close();
    await Promise.all([workspace, profile].map(dir => rm(dir, { recursive: true, force: true })));
  }
});
