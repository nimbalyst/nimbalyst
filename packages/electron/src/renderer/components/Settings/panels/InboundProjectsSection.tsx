import React, { useEffect, useState } from 'react';
import { settingAnchor } from '../settingsControls';

interface InboundProjectsSectionProps {
  /** The project whose Settings panel is open. */
  workspacePath: string;
  orchestration: { project: string | null; targets: string[] };
  onChanged: (change: 'add' | 'remove' | 'select') => Promise<void>;
  onError: (message: string) => void;
}

const nameOf = (projectPath: string) => projectPath.split(/[\\/]/).filter(Boolean).pop() ?? projectPath;

/** One local orchestration configuration, visible from every project's Settings. */
export const InboundProjectsSection: React.FC<InboundProjectsSectionProps> = ({ workspacePath, orchestration, onChanged, onError }) => {
  const { project, targets: projects } = orchestration;
  const [recent, setRecent] = useState<Array<{ path: string; name: string }>>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let current = true;
    window.electronAPI.invoke('get-recent-workspaces')
      .then((items) => { if (current && Array.isArray(items)) setRecent(items); })
      .catch((err) => console.error('Failed to load projects:', err));
    return () => { current = false; };
  }, []);

  const change = async (kind: 'add' | 'remove' | 'select', projectPath: string) => {
    setSaving(true);
    try {
      if (kind === 'select') {
        await window.electronAPI.invoke('permissions:setOrchestrationProject', projectPath || null);
      } else {
        await window.electronAPI.invoke(`permissions:${kind}InboundProject`, projectPath, project);
      }
      await onChanged(kind);
    } catch (err) {
      console.error(`Failed to ${kind} project:`, err);
      onError(err instanceof Error ? err.message : `Failed to ${kind} project`);
    } finally {
      setSaving(false);
    }
  };

  const choices = [...recent];
  for (const candidate of [workspacePath, project]) {
    if (candidate && !choices.some(item => item.path === candidate)) choices.push({ path: candidate, name: nameOf(candidate) });
  }
  const available = choices.filter((item) => item.path !== project && !projects.includes(item.path));

  return (
    <div {...settingAnchor('project-agent-permissions.orchestration')} className="permissions-section permissions-inbound-projects mb-6">
      <div className="permissions-section-header flex items-center gap-2 text-sm font-medium text-[var(--nim-text)] mb-2">
        <span>Project Orchestration</span>
        <span className="permissions-section-count text-xs px-1.5 py-0.5 rounded bg-[var(--nim-bg-tertiary)] text-[var(--nim-text-muted)]">{projects.length}</span>
      </div>
      <p className="permissions-section-description text-xs text-[var(--nim-text-muted)] mb-3">
        Choose one central project on this machine to delegate tasks to the projects below.
        It can follow up with sessions it creates and receive their final reports.
        Each task runs with its target project&apos;s trust and permissions, including file changes and commands.
        Target projects cannot delegate onward or start conversations with other projects.
      </p>
      <label className="block text-xs text-[var(--nim-text)] mb-3">
        Orchestration project
        <select aria-label="Orchestration project" value={project ?? ''} disabled={saving}
          className="block max-w-full mt-1 px-2 py-1.5 rounded border border-[var(--nim-border)] bg-[var(--nim-bg)] text-[var(--nim-text)]"
          onChange={e => void change('select', e.target.value)}>
          <option value="">None (disabled)</option>
          {choices.map(item => <option key={item.path} value={item.path}>{`${item.name} (${item.path})`}</option>)}
        </select>
      </label>
      <p className="text-xs text-[var(--nim-text-muted)] mb-3">Changing the orchestration project clears its target list. This setting applies across this desktop app.</p>
      {projects.length === 0 ? (
        <div className="permissions-empty-state text-xs text-[var(--nim-text-faint)] py-4 px-3 mb-3 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)]">
          No target projects selected. Cross-project delegation is disabled.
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
        aria-label="Add a delegation target"
        value=""
        disabled={saving || !project || available.length === 0}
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
