// @vitest-environment node
import { createStore } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';

const { showError } = vi.hoisted(() => ({ showError: vi.fn() }));
vi.mock('../../../services/ErrorNotificationService', () => ({ errorNotificationService: { showError } }));

import { externalEditorSettingsAtom, openInExternalEditorAtom } from '../appSettings';

afterEach(() => vi.unstubAllGlobals());

it('shows an error only when the external editor could not be opened', async () => {
  const openInExternalEditor = vi.fn().mockResolvedValue({ success: true });
  vi.stubGlobal('window', { electronAPI: { openInExternalEditor } });
  const store = createStore();
  store.set(externalEditorSettingsAtom, { editorType: 'cursor', customPath: undefined });

  await store.set(openInExternalEditorAtom, '/project/a.md');
  expect(showError).not.toHaveBeenCalled();

  openInExternalEditor.mockResolvedValue({ success: false, error: 'Could not find "cursor".' });
  await store.set(openInExternalEditorAtom, '/project/a.md');
  expect(showError).toHaveBeenCalledExactlyOnceWith('Could not open external editor', 'Could not find "cursor".');
});
