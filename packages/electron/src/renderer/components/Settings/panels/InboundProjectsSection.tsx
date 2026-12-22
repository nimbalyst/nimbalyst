import React, { useEffect, useState } from 'react';

interface InboundProjectsSectionProps {
  /** The project being configured: the one that would be asked. */
  workspacePath: string;
  /** Projects whose agents may ask it. */
  projects: string[];
  onChanged: (change: 'add' | 'remove') => Promise<void>;
  onError: (message: string) => void;
}

const nameOf = (projectPath: string) => projectPath.split(/[\\/]/).filter(Boolean).pop() ?? projectPath;

/** Project Permissions: which other projects' agents may ask this one. */
export const InboundProjectsSection: React.FC<InboundProjectsSectionProps> = ({ workspacePath, projects, onChanged, onError }) => {
  const [recent, setRecent] = useState<Array<{ path: string; name: string }>>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let current = true;
    window.electronAPI.invoke('get-recent-workspaces')
      .then((items) => { if (current && Array.isArray(items)) setRecent(items); })
      .catch((err) => console.error('Failed to load projects:', err));
    return () => { current = false; };
  }, []);

  const change = async (kind: 'add' | 'remove', projectPath: string) => {
    setSaving(true);
    try {
      await window.electronAPI.invoke(`permissions:${kind}InboundProject`, workspacePath, projectPath);
      await onChanged(kind);
    } catch (err) {
      console.error(`Failed to ${kind} project:`, err);
      onError(err instanceof Error ? err.message : `Failed to ${kind} project`);
    } finally {
      setSaving(false);
    }
  };

  const available = recent.filter((item) => item.path !== workspacePath && !projects.includes(item.path));

  return (
    <div className="permissions-section permissions-inbound-projects mb-6">
      <div className="permissions-section-header flex items-center gap-2 text-sm font-medium text-[var(--nim-text)] mb-2">
        <span>Projects Whose Agents May Ask This One</span>
        <span className="permissions-section-count text-xs px-1.5 py-0.5 rounded bg-[var(--nim-bg-tertiary)] text-[var(--nim-text-muted)]">{projects.length}</span>
      </div>
      <p className="permissions-section-description text-xs text-[var(--nim-text-muted)] mb-3">
        Agents in a listed project can start a session here with a question and get its answers back.
        That session runs with this project&apos;s trust and permission mode, so a question can lead it to change files or run commands, not only read.
        Agents here cannot ask the listed project unless its own settings allow it.
      </p>
      {projects.length === 0 ? (
        <div className="permissions-empty-state text-xs text-[var(--nim-text-faint)] py-4 px-3 mb-3 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)]">
          No projects. Agents in other projects cannot ask this one.
        </div>
      ) : (
        <div className="permissions-inbound-list flex flex-col gap-2 mb-3">
          {projects.map((projectPath) => (
            <div key={projectPath} className="permissions-inbound-item flex items-center justify-between p-2 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)]">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <span className="material-symbols-outlined text-[var(--nim-text-muted)] text-base">folder</span>
                <span className="text-xs font-medium text-[var(--nim-text)] shrink-0">{nameOf(projectPath)}</span>
                <span className="text-xs text-[var(--nim-text-faint)] truncate" title={projectPath}>{projectPath}</span>
              </div>
              <button
                className="permissions-inbound-remove w-6 h-6 flex items-center justify-center rounded text-[var(--nim-text-muted)] hover:text-[var(--nim-error)] hover:bg-[var(--nim-bg-hover)] cursor-pointer bg-transparent border-none disabled:opacity-50"
                onClick={() => change('remove', projectPath)}
                disabled={saving}
                title="Remove project"
                aria-label={`Remove ${nameOf(projectPath)}`}
              >
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" className="w-3.5 h-3.5">
                  <path d="M2 4h12M6 4V2.5A1.5 1.5 0 017.5 1h1A1.5 1.5 0 0110 2.5V4M5 7v5M8 7v5M11 7v5M3 4v9.5A1.5 1.5 0 004.5 15h7a1.5 1.5 0 001.5-1.5V4" />
                </svg>
              </button>
            </div>
          ))}
        </div>
      )}
      <select
        className="permissions-inbound-add max-w-full px-2 py-1.5 rounded text-xs border border-[var(--nim-border)] bg-[var(--nim-bg)] text-[var(--nim-text)] disabled:opacity-50"
        aria-label="Add a project whose agents may ask this one"
        value=""
        disabled={saving || available.length === 0}
        onChange={(e) => { if (e.target.value) void change('add', e.target.value); }}
      >
        <option value="">{available.length === 0 ? 'No other recent projects' : 'Add a project...'}</option>
        {available.map((item) => (
          <option key={item.path} value={item.path}>{`${item.name} (${item.path})`}</option>
        ))}
      </select>
    </div>
  );
};
