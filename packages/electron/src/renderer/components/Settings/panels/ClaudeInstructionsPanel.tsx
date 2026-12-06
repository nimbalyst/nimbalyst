import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import type { ClaudeInstructionPreference, ClaudeInstructionPreview, ClaudeInstructionProvider } from '@nimbalyst/runtime/ai/claudeInstructions';
import { defaultAgentModelAtom, setAIDebugSettingsAtom, showPromptAdditionsAtom } from '../../../store/atoms/appSettings';

const actionClass = 'px-2.5 py-1 rounded border border-[var(--nim-border)] hover:bg-[var(--nim-bg-hover)] disabled:opacity-50';
const previewClass = 'claude-instructions-preview select-text max-h-60 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] p-2 font-mono text-xs leading-relaxed';

/** The preview and its defaults come from the same provider code that constructs a new session. */
export function ClaudeInstructionsPanel({ workspacePath, open, trackersEnabled }: { workspacePath?: string; open: boolean; trackersEnabled: boolean }) {
  const defaultModel = useAtomValue(defaultAgentModelAtom);
  const showPromptAdditions = useAtomValue(showPromptAdditionsAtom);
  const updateDebugSettings = useSetAtom(setAIDebugSettingsAtom);
  const [provider, setProvider] = useState<ClaudeInstructionProvider>(
    defaultModel.startsWith('claude-code-cli:') ? 'claude-code-cli' : 'claude-code',
  );
  const [preview, setPreview] = useState<ClaudeInstructionPreview | null>(null);
  const [draft, setDraft] = useState<{ text: string; expected: ClaudeInstructionPreference; compare: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [readError, setReadError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [refreshVersion, setRefreshVersion] = useState(0);
  const readGeneration = useRef(0);
  const busy = loading || saving;
  const error = readError || saveError;

  const refresh = useCallback(async (reloadDraftBase: boolean) => {
    const generation = ++readGeneration.current;
    setLoading(true);
    setReadError('');
    try {
      const result: ClaudeInstructionPreview = await window.electronAPI.invoke('mcp-config:get-claude-instructions', provider, workspacePath);
      if (generation !== readGeneration.current) return;
      setPreview(result);
      if (reloadDraftBase) {
        setSaveError('');
        setDraft(current => current && { ...current, expected: result.preference, compare: true });
      }
    } catch (err) {
      if (generation === readGeneration.current) setReadError(err instanceof Error ? err.message : 'Could not load instructions.');
    } finally {
      if (generation === readGeneration.current) setLoading(false);
    }
  }, [provider, workspacePath]);

  const sdkTrackersEnabled = provider === 'claude-code' && trackersEnabled;
  useEffect(() => {
    if (open) void refresh(false);
    return () => { ++readGeneration.current; };
  }, [open, sdkTrackersEnabled, refresh, refreshVersion]);

  const save = async (next: ClaudeInstructionPreference) => {
    if (!preview || busy) return;
    const generation = readGeneration.current;
    setSaving(true);
    setSaveError('');
    try {
      const updated: ClaudeInstructionPreview = await window.electronAPI.invoke(
        'mcp-config:set-claude-instructions', provider, next, draft?.expected ?? preview.preference, workspacePath,
      );
      // A workspace or tracker change during the write needs a fresh default for that context.
      if (generation === readGeneration.current) setPreview(updated);
      else setRefreshVersion(version => version + 1);
      setDraft(null);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not save instructions.');
    } finally {
      setSaving(false);
    }
  };

  const savedText = preview?.preference.customText ?? preview?.defaultText ?? '';
  return (
    <section aria-label="Claude instructions" className="claude-instructions-panel space-y-2 border-b border-[var(--nim-border)] bg-[var(--nim-bg)] p-3 text-xs text-[var(--nim-text)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 font-medium">
          Agent
          <select
            className="rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] px-2 py-1"
            value={provider}
            disabled={draft !== null || saving}
            onChange={event => {
              setPreview(null);
              setSaveError('');
              setProvider(event.target.value as ClaudeInstructionProvider);
            }}
          >
            <option value="claude-code">Claude Agent</option>
            <option value="claude-code-cli">Claude Code CLI</option>
          </select>
        </label>
        {preview && (
          <span role="status" className="text-[var(--nim-text-muted)]">
            {saving ? 'Saving…' : !preview.preference.enabled ? 'Instructions off' : preview.preference.customText === undefined ? 'Using default instructions' : 'Using custom instructions'}
          </span>
        )}
      </div>
      <p className="text-[var(--nim-text-muted)]">
        Applies to new regular sessions across projects. Core tools and session naming (name, tags and phase) stay on when instructions are off.
      </p>
      {preview && (
        <>
          {provider === 'claude-code' && (
            <>
              <p className="text-[var(--nim-text-muted)]">
                The default adapts to the workspace and session. Custom instructions use your saved wording across projects. Each session also gets its naming instructions and, when they apply, its worktree, repository, voice instructions, or a session directive.
              </p>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={showPromptAdditions} onChange={event => updateDebugSettings({ showPromptAdditions: event.target.checked })} />
                Show actual prompt additions in chat
              </label>
            </>
          )}
          {draft ? (
            <textarea
              aria-label="Instructions"
              autoFocus
              value={draft.text}
              readOnly={saving}
              rows={10}
              onChange={event => setDraft({ ...draft, text: event.target.value })}
              className="select-text block w-full resize-y rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] p-2 font-mono text-xs leading-relaxed"
            />
          ) : (
            <pre aria-label={preview.preference.enabled ? 'Instructions' : 'Saved instructions'} tabIndex={0} className={previewClass}>
              {savedText}
            </pre>
          )}
          {preview.preference.customText !== undefined && (
            <details className="claude-instructions-default">
              <summary>Built-in default</summary>
              <pre tabIndex={0} className={previewClass}>{preview.defaultText}</pre>
            </details>
          )}
          {draft?.compare && (
            <details className="claude-instructions-compare">
              <summary>Compare with saved instructions</summary>
              <pre tabIndex={0} className={previewClass}>{savedText}</pre>
            </details>
          )}
          <div className="flex flex-wrap gap-2">
            {draft ? (
              <>
                <button type="button" className={actionClass} disabled={busy || !draft.text.trim() || draft.text === savedText} onClick={() => void save({ enabled: draft.expected.enabled, customText: draft.text })}>Save</button>
                <button type="button" className={actionClass} disabled={saving} onClick={() => { setDraft(null); setSaveError(''); }}>Cancel</button>
              </>
            ) : (
              <>
                <button type="button" className={actionClass} disabled={busy || !!readError} onClick={() => setDraft({ text: savedText, expected: preview.preference, compare: false })}>Edit</button>
                <button type="button" className={actionClass} disabled={busy || !!readError} onClick={() => void save({ ...preview.preference, enabled: !preview.preference.enabled })}>
                  {preview.preference.enabled ? 'Turn off' : 'Turn on'}
                </button>
                {(!preview.preference.enabled || preview.preference.customText !== undefined) && (
                  <button type="button" className={actionClass} disabled={busy || !!readError} onClick={() => void save({ enabled: true })}>Restore default</button>
                )}
              </>
            )}
          </div>
        </>
      )}
      {!preview && !error && <p role="status">Loading instructions…</p>}
      {error && (
        <div className="flex flex-wrap items-center gap-2">
          <span role="alert" className="select-text text-[var(--nim-error)]">{error}</span>
          <button type="button" className={actionClass} disabled={saving} onClick={() => void refresh(true)}>Reload saved instructions</button>
        </div>
      )}
    </section>
  );
}
