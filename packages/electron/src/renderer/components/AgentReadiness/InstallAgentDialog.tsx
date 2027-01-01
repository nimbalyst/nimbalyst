import React, { useEffect, useId, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { CliAgentId } from '@nimbalyst/runtime/ai/server/customCliPath';
import { cliAgent, cliInstallCommand } from '../../../shared/cliAgents';
import { openInstallTerminal } from '../../services/cliInstall';
import { activeWorkspacePathAtom } from '../../store/atoms/openProjects';
import { useAgentCli, useCustomCliPath } from '../GlobalSettings/panels/agentCli/useAgentCli';

export interface InstallAgentDialogData {
  agentId: CliAgentId;
  /** Receives the custom path to use, empty for none. By default it is saved for all projects. */
  onChoose?: (customPath: string) => void;
  /** The custom path in use. By default the one for all projects. */
  customPath?: string;
  /** When choosing for one project: the custom path of all projects, empty for none. */
  inheritedPath?: string;
  /** Offers the built-in version. By default if the agent has one. */
  builtIn?: boolean;
}

type Source = 'default' | 'cli' | 'path';

const CODE = 'mt-1 block select-text break-all rounded bg-[var(--nim-code-bg)] px-2 py-1 text-[12px] text-[var(--nim-code-text)]';

/** Chooses what runs an agent, and installs it if needed: its built-in version, its CLI or another executable. */
export function InstallAgentDialog({ onClose, data }: {
  onClose: () => void;
  data: InstallAgentDialogData;
}): React.ReactElement {
  const { agentId, inheritedPath } = data;
  const { title, cli: { name, install }, ...agent } = cliAgent(agentId);
  const builtIn = data.builtIn ?? agent.builtIn;
  const forProject = inheritedPath !== undefined;
  const titleId = useId();
  const workspacePath = useAtomValue(activeWorkspacePathAtom);
  const [globalPath, saveForAllProjects] = useCustomCliPath(agentId);
  const choose = data.onChoose ?? saveForAllProjects;
  const current = data.customPath ?? globalPath;
  const found = useAgentCli(agentId, '');
  const [picked, setSource] = useState<Source | null>(null);
  const hasDefault = builtIn || forProject;
  const source = picked ?? (current && current !== found.path ? 'path' : !current && hasDefault ? 'default' : 'cli');
  const [path, setPath] = useState(current);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // npm keeps running when the dialog is closed, but must not change the settings any more.
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);
  const inTerminal = install.kind === 'script';

  const submit = async () => {
    setBusy(true);
    setMessage(null);
    try {
      if (source === 'default') {
        choose('');
      } else if (source === 'path') {
        const { installed } = await window.electronAPI.invoke('cli:checkInstallation', agentId, path.trim());
        if (!installed) throw new Error('No working CLI at this path.');
        choose(path.trim());
      } else if (!found.path && inTerminal) {
        if (!await openInstallTerminal(agentId, workspacePath)) {
          setMessage('No project is open, so the install command was copied to the clipboard. Paste it into a terminal to run it.');
          return;
        }
      } else {
        const cliPath = found.path ?? (await window.electronAPI.invoke('cli:install', agentId)).path;
        if (!open.current) return;
        // Without a path, the default applies.
        choose(hasDefault ? cliPath : '');
      }
      onClose();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const browse = async () => {
    const result = await window.electronAPI.openFileDialog({ title: 'Select CLI Executable', buttonLabel: 'Select' });
    if (result?.filePaths?.[0]) setPath(result.filePaths[0]);
  };

  const action = source !== 'cli' || found.path ? 'Use' : inTerminal ? 'Install in terminal' : 'Install';
  return (
    <div className="install-agent-dialog nim-overlay" onClick={onClose}>
      <form
        className="w-[calc(100%_-_32px)] max-w-[520px] rounded-xl border border-nim bg-nim p-6 text-[13px] text-nim shadow-2xl"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="install-agent-dialog"
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => { event.preventDefault(); void submit(); }}
      >
        <h2 id={titleId} className="m-0 mb-4 text-[17px] font-semibold">{title} installation</h2>
        <fieldset className="m-0 flex flex-col gap-4 border-none p-0" disabled={busy}>
          {hasDefault && (
            <label className="flex items-start gap-2">
              <input type="radio" name="source" checked={source === 'default'} onChange={() => setSource('default')} />
              <span className="min-w-0 flex-1">
                {forProject ? 'Same as all projects' : 'Built-in agent'}
                <span className="mt-1 block break-all text-[12px] text-nim-muted">
                  {inheritedPath || (builtIn ? 'The version made for this Nimbalyst release.' : 'The CLI found on this computer.')}
                </span>
              </span>
            </label>
          )}
          <label className="flex items-start gap-2">
            <input type="radio" name="source" checked={source === 'cli'} onChange={() => setSource('cli')} />
            <span className="min-w-0 flex-1">
              {name}{found.path && ` (found${found.version ? `, ${found.version}` : ''})`}
              <code className={CODE}>{found.path ?? cliInstallCommand(agentId)}</code>
              {!found.path && inTerminal && (
                <span className="mt-1 block text-[12px] text-nim-muted">Opens a terminal with this command typed in. Press Enter there to run it.</span>
              )}
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input type="radio" name="source" checked={source === 'path'} onChange={() => setSource('path')} />
            <span className="min-w-0 flex-1">
              Another executable
              <span className="mt-1 flex gap-2">
                <input
                  type="text"
                  aria-label="Path to the executable"
                  className="nim-input min-w-0 flex-1 font-mono text-[12px]"
                  placeholder="/path/to/executable"
                  value={path}
                  onFocus={() => setSource('path')}
                  onChange={(event) => setPath(event.target.value)}
                />
                <button type="button" className="nim-btn-secondary" onClick={() => { setSource('path'); void browse(); }}>Browse</button>
              </span>
            </span>
          </label>
        </fieldset>
        <p className="mb-0 mt-4 text-[12px] text-nim-faint">
          Applies to {forProject ? 'this project only' : 'all projects'}, from the next agent session.
        </p>
        {message && <p className="mb-0 mt-4 max-h-40 select-text overflow-y-auto whitespace-pre-wrap text-[12px] text-nim-muted" role="alert">{message}</p>}
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" className="nim-btn-secondary" onClick={onClose}>{busy ? 'Close' : 'Cancel'}</button>
          <button type="submit" className="nim-btn-primary" disabled={busy || (source === 'path' && !path.trim())}>{busy ? 'Working...' : action}</button>
        </div>
      </form>
    </div>
  );
}
