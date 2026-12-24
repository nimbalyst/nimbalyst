// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import { projectRawMessagesToViewMessages } from '@nimbalyst/runtime/ai/server/transcript/projectRawMessages';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, options: { sessionId: string }) => Promise<unknown>>(),
  loadViewMessages: vi.fn(),
  writeFile: vi.fn(),
  writeClipboardText: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => null },
  dialog: { showSaveDialog: async () => ({ canceled: false, filePath: '/unused/export.html' }) },
}));
vi.mock('fs/promises', () => ({ writeFile: mocks.writeFile }));
vi.mock('../../utils/systemClipboard', () => ({ writeClipboardText: mocks.writeClipboardText }));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, handler: (event: unknown, options: { sessionId: string }) => Promise<unknown>) => {
    mocks.handlers.set(channel, handler);
  },
}));
vi.mock('../../utils/logger', () => ({ logger: { file: { info: vi.fn(), error: vi.fn() } } }));
vi.mock('../../services/analytics/AnalyticsService', () => ({
  AnalyticsService: { getInstance: () => ({ sendEvent: vi.fn() }) },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: async (id: string) => ({ id, title: 'Color choices', provider: 'claude-code' }) },
}));
vi.mock('../../utils/transcriptHelpers', () => ({ loadViewMessages: mocks.loadViewMessages }));
vi.mock('../../utils/dialogPaths', () => ({ getDialogDefaultPath: vi.fn(), rememberDialogSelection: vi.fn() }));
vi.mock('../../services/AnimationGifRecorder', () => ({ recordAnimationGif: vi.fn() }));
vi.mock('../../services/AnimationVideoRecorder', () => ({ recordAnimationVideo: vi.fn() }));

import { registerExportHandlers } from '../ExportHandlers';

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.handlers.clear();
  const messages = await projectRawMessagesToViewMessages([
    {
      id: 1, sessionId: 's1', direction: 'input', source: 'claude-code', createdAt: new Date(1),
      content: JSON.stringify({ prompt: 'Typed text' }),
    },
    {
      id: 2, sessionId: 's1', direction: 'input', source: 'claude-code', createdAt: new Date(2),
      content: JSON.stringify({ prompt: '[Nimbalyst: Message from extension widget "com.test.colors".]\nSelected blue' }),
      metadata: { promptProvenance: { actor: 'extension', origin: 'extension-widget', extensionId: 'com.test.colors', toolCallId: 'call-1' } },
    },
  ], 'claude-code');
  mocks.loadViewMessages.mockResolvedValue({ success: true, messages });
  registerExportHandlers();
});

it('labels the widget in the HTML export and leaves out the model prefix', async () => {
  await expect(mocks.handlers.get('export:sessionToHtml')!({ sender: {} }, { sessionId: 's1' }))
    .resolves.toEqual({ success: true, filePath: '/unused/export.html' });
  const html = mocks.writeFile.mock.calls[0][1];
  expect(html).toContain('From com.test.colors widget');
  expect(html).toContain('Selected blue');
  expect(html).not.toContain('Nimbalyst: Message from extension widget');
});

it('attributes the widget alongside a typed prompt in a plain-text transcript copy', async () => {
  await expect(mocks.handlers.get('export:sessionToClipboard')!({}, { sessionId: 's1' }))
    .resolves.toEqual({ success: true });
  const text = mocks.writeClipboardText.mock.calls[0][0];
  expect(text).toContain('## User\nTyped text');
  expect(text).toContain('## From com.test.colors widget\nSelected blue');
  expect(text).not.toContain('Nimbalyst: Message from extension widget');
});
