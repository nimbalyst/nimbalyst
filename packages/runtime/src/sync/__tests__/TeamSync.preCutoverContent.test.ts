/**
 * Client-side counterpart to the server's NIM-2231 fail-closed change.
 *
 * The retired client-managed lane is gone, so the client holds no org key. The
 * server serves content it owns as PLAINTEXT with the empty-iv sentinel; a
 * NON-EMPTY iv means the row is pre-cutover ciphertext nothing can read.
 *
 * Those rows must surface as locked/failed, never as text. Rendering raw base64
 * as a document title is the specific regression this guards: the shared-tree
 * builder splits titles on '/', so a base64 title shreds the tree.
 */

import { describe, expect, it, vi } from 'vitest';
import { asTeamJwt, asTeamMemberId } from '../../auth/jwtScopes';
import { TeamSyncProvider } from '../TeamSync';
import type { TeamSyncConfig } from '../teamSyncTypes';

function createProvider(overrides: Partial<TeamSyncConfig> = {}): TeamSyncProvider {
  const config: TeamSyncConfig = {
    serverUrl: 'ws://example.test',
    getJwt: async () => asTeamJwt('token'),
    orgId: 'org-1',
    teamMemberId: asTeamMemberId('user-1'),
    ...overrides,
  };
  return new TeamSyncProvider(config);
}

describe('TeamSyncProvider pre-cutover content', () => {
  it('only warns on ciphertext in the authoritative index, not the preceding raw snapshot', async () => {
    const provider = createProvider();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const decoder = provider as unknown as {
        decryptDocuments: (docs: unknown[], options?: { quietLockedWarnings: boolean }) => Promise<unknown>;
      };
      const docs = [{ documentId: 'doc', titleIv: 'iv', encryptedTitle: 'ciphertext' }];
      await decoder.decryptDocuments(docs, { quietLockedWarnings: true });
      expect(warn).not.toHaveBeenCalled();
      await decoder.decryptDocuments(docs);
      expect(warn).toHaveBeenCalledWith('[TeamSync] doc-index sync:', 1, 'entries,', 1, 'unreadable pre-cutover ciphertext titles');
    } finally {
      warn.mockRestore();
      provider.destroy();
    }
  });

  it('marks a doc-index title with a non-empty iv as decryptFailed instead of showing ciphertext', async () => {
    const onDocumentsLoaded = vi.fn();
    const provider = createProvider({ onDocumentsLoaded });

    await (provider as unknown as {
      handleDocIndexSyncResponse: (msg: unknown) => Promise<void>;
    }).handleDocIndexSyncResponse({
      type: 'docIndexSyncResponse',
      documents: [
        {
          documentId: 'doc-plain',
          encryptedTitle: 'Readable Title',
          titleIv: '',
          documentType: 'markdown',
          createdBy: 'user-1',
          createdAt: 1,
          updatedAt: 2,
          projectId: 'project-plain',
          lastWriterUserId: null,
          parentFolderId: null,
          trashedAt: null,
        },
        {
          documentId: 'doc-legacy',
          encryptedTitle: 'c2hyZWRkZWQvYnkvc2xhc2hlcw==',
          titleIv: 'bm9uLWVtcHR5LWl2',
          documentType: 'markdown',
          createdBy: 'user-1',
          createdAt: 1,
          updatedAt: 2,
          projectId: 'project-legacy',
          lastWriterUserId: null,
          parentFolderId: null,
          trashedAt: null,
        },
      ],
    });

    const documents = onDocumentsLoaded.mock.calls[0][0] as Array<{
      documentId: string; projectId?: string | null; title: string; decryptFailed?: boolean;
    }>;
    const plain = documents.find(d => d.documentId === 'doc-plain');
    const legacy = documents.find(d => d.documentId === 'doc-legacy');

    expect(plain).toMatchObject({ title: 'Readable Title', projectId: 'project-plain' });
    expect(plain?.decryptFailed).toBeUndefined();

    expect(legacy?.decryptFailed).toBe(true);
    expect(legacy?.projectId).toBe('project-legacy');
    expect(legacy?.title).not.toContain('c2hyZWRkZWQ');

    provider.destroy();
  });

  it('keeps a known title when a broadcast for the same document carries an unreadable one', async () => {
    const onDocumentChanged = vi.fn();
    const provider = createProvider({ onDocumentChanged });
    const row = {
      documentType: 'markdown', createdBy: 'user-1', createdAt: 1, updatedAt: 2, projectId: 'p', parentFolderId: null,
    };
    const receive = (document: Record<string, unknown>) =>
      (provider as any).handleMessage({ data: JSON.stringify({ type: 'docIndexBroadcast', document }) });

    // A converted folder: never written.
    await receive({ ...row, documentId: 'known', encryptedTitle: 'Specs', titleIv: '', hasContent: false });
    // A body edit on an older server re-broadcast the at-rest ciphertext.
    await receive({ ...row, documentId: 'known', encryptedTitle: 'Q2lwaGVy', titleIv: 'aXY=', updatedAt: 9 });
    await receive({ ...row, documentId: 'unknown', encryptedTitle: 'Q2lwaGVy', titleIv: 'aXY=' });

    expect(onDocumentChanged.mock.calls[0][0].hasContent).toBe(false);
    // An older server sends no flag: a page, never a folder.
    expect(onDocumentChanged.mock.calls[1][0].hasContent).toBeUndefined();
    expect(onDocumentChanged.mock.calls[1][0]).toMatchObject({ documentId: 'known', title: 'Specs', updatedAt: 9 });
    expect(onDocumentChanged.mock.calls[1][0].decryptFailed).toBeUndefined();
    expect(onDocumentChanged.mock.calls[2][0]).toMatchObject({ documentId: 'unknown', title: '', decryptFailed: true });
    provider.destroy();
  });

  it('refuses a folder name with a non-empty iv rather than returning ciphertext', async () => {
    const provider = createProvider();
    const decryptFolderName = (provider as unknown as {
      decryptFolderName: (name: string, iv: string) => Promise<string>;
    }).decryptFolderName.bind(provider);

    await expect(decryptFolderName('Plain Folder', '')).resolves.toBe('Plain Folder');
    await expect(decryptFolderName('Y2lwaGVydGV4dA==', 'bm9uLWVtcHR5')).rejects.toThrow(
      /pre-cutover client-encrypted content/,
    );

    provider.destroy();
  });

  it('sends plaintext titles with the empty-iv sentinel', async () => {
    const provider = createProvider();
    const sent: Array<Record<string, unknown>> = [];
    (provider as unknown as { send: (m: Record<string, unknown>) => void }).send =
      (message) => {
        sent.push(message);
        // Stand in for the server's `docIndexRegistered` ack, which
        // `registerDocument` now waits on (NIM-2472).
        if (message.type === 'docIndexRegister') {
          (provider as any).resolveRegisterAck(message.documentId, true);
        }
      };

    await provider.registerDocument('doc-1', 'Notes.md', 'markdown', null);
    await provider.updateDocumentTitle('doc-1', 'Renamed.md');

    expect(sent).toEqual([
      expect.objectContaining({ type: 'docIndexRegister', encryptedTitle: 'Notes.md', titleIv: '' }),
      expect.objectContaining({ type: 'docIndexUpdate', encryptedTitle: 'Renamed.md', titleIv: '' }),
    ]);
    // No client-asserted key epoch travels on the wire any more.
    expect(sent.every(m => !('orgKeyFingerprint' in m))).toBe(true);

    provider.destroy();
  });
});
