/**
 * SelfHostedNodeSection — "Your own server", the last section of the
 * Cloudflare Sandboxes panel.
 *
 * Exports a settings folder (config, node credential, workspace map, systemd
 * unit) for `nimbalyst-node serve` running on a machine the user owns, and
 * lists the servers already added so each can be removed again. Removing a
 * server revokes its node credential, so Remove is two-step.
 *
 * All work happens in the main process behind SELF_HOSTED_NODE_CHANNELS; this
 * component only invokes those channels and subscribes to no IPC events.
 */

import type { JSX } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SELF_HOSTED_NODE_CHANNELS,
  type ExportSelfHostedNodeResult,
  type SelfHostedNodeRecord,
} from '../../../../shared/selfHostedNode';
import type { CloudflareSandboxError } from '../../../../shared/cloudflareSandbox';
import { invokeSandbox } from './CloudflareSandboxClient';

const REPOSITORY_URL = 'https://github.com/nimbalyst/nimbalyst.git';

const headingClass = 'text-[13px] font-semibold text-[var(--nim-text)] mb-1';
const hintClass = 'text-[12px] leading-relaxed text-[var(--nim-text-muted)]';
const inputClass =
  'px-2.5 py-1.5 text-[13px] bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded-md text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)]';
const buttonClass =
  'px-3 py-1.5 text-[13px] rounded-md border border-[var(--nim-border)] bg-[var(--nim-bg)] text-[var(--nim-text)] hover:border-[var(--nim-primary)] disabled:opacity-50 disabled:cursor-not-allowed transition-colors';
const dangerButtonClass =
  'px-3 py-1.5 text-[13px] rounded-md border border-[var(--nim-error)] bg-[var(--nim-bg)] text-[var(--nim-error)] hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity';

type Exported = Extract<ExportSelfHostedNodeResult, { cancelled: false }>;

/** Single-quotes a value for a POSIX shell so a path with spaces still pastes. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The commands the user runs to install an exported folder; none holds a secret. */
function installCommands(bundleDir: string, serverDir: string): { label: string; command: string }[] {
  return [
    {
      label: `Copy the folder to your server, then delete the local copy. ${serverDir} must not exist yet, or the folder is copied inside it`,
      command: `scp -r ${shellQuote(bundleDir)} user@your-server:${serverDir}`,
    },
    {
      label: 'On the server, build the node from a checkout (Node.js 24 and git are required)',
      command: [
        `git clone ${REPOSITORY_URL} ${serverDir}/app`,
        `cd ${serverDir}/app`,
        'corepack enable',
        'pnpm install --frozen-lockfile',
        'pnpm run build:workspace-deps',
        'pnpm --filter @nimbalyst/runtime run build:node',
        'pnpm --filter @nimbalyst/node run build',
      ].join('\n'),
    },
    {
      label: 'Log in to Claude Code as the user the node runs under',
      command: 'claude',
    },
    {
      label: 'systemd user units do not see Node from nvm or fnm, so write its absolute path into the unit',
      command: `sed -i "s|/usr/bin/env node|$(command -v node)|" ${serverDir}/nimbalyst-node.service`,
    },
    {
      label: 'Keep user services running without a login session (may need an administrator on some systems)',
      command: 'loginctl enable-linger "$USER"',
    },
    {
      label: 'Start the node',
      command: `systemctl --user link ${serverDir}/nimbalyst-node.service && systemctl --user enable --now nimbalyst-node`,
    },
  ];
}

function ErrorNote({ error, testId }: { error: CloudflareSandboxError; testId?: string }): JSX.Element {
  return (
    <p className="text-[12px] text-[var(--nim-error)] mt-2" role="alert" data-testid={testId}>
      {error.message}
    </p>
  );
}

export function SelfHostedNodeSection({ workspacePath }: { workspacePath?: string }): JSX.Element {
  const [records, setRecords] = useState<SelfHostedNodeRecord[]>([]);
  const [listError, setListError] = useState<CloudflareSandboxError | null>(null);

  const [name, setName] = useState('');
  const [serverDir, setServerDir] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<CloudflareSandboxError | null>(null);
  const [exported, setExported] = useState<Exported | null>(null);

  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<CloudflareSandboxError | null>(null);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const loadRecords = useCallback(async () => {
    const response = await invokeSandbox<SelfHostedNodeRecord[]>(SELF_HOSTED_NODE_CHANNELS.list);
    if (!mounted.current) return;
    if (response.success) {
      setRecords(response.data);
      setListError(null);
    } else {
      setListError(response.error);
    }
  }, []);

  useEffect(() => {
    void loadRecords();
  }, [loadRecords]);

  const canSubmit = !!workspacePath && name.trim().length > 0 && serverDir.trim().length > 0 && !exporting;

  const handleExport = useCallback(async () => {
    if (!workspacePath || exporting) return;
    const request = { workspacePath, name: name.trim(), serverDir: serverDir.trim() };
    setExporting(true);
    setExportError(null);
    setExported(null);
    const response = await invokeSandbox<ExportSelfHostedNodeResult>(SELF_HOSTED_NODE_CHANNELS.export, request);
    if (!mounted.current) return;
    setExporting(false);
    if (!response.success) {
      setExportError(response.error);
      // A failed export may still have left a record behind (revoke failed), so re-read.
      void loadRecords();
      return;
    }
    // The user dismissed the folder picker: nothing was issued, nothing to show.
    if (response.data.cancelled) return;
    setExported(response.data);
    setName('');
    setServerDir('');
    void loadRecords();
  }, [workspacePath, exporting, name, serverDir, loadRecords]);

  const handleRemove = useCallback(async (deviceId: string) => {
    if (removingId) return;
    setRemovingId(deviceId);
    setRemoveError(null);
    const response = await invokeSandbox<SelfHostedNodeRecord[]>(SELF_HOSTED_NODE_CHANNELS.remove, { deviceId });
    if (!mounted.current) return;
    setRemovingId(null);
    setConfirmingId(null);
    if (response.success) setRecords(response.data);
    else setRemoveError(response.error);
  }, [removingId]);

  return (
    <section className="self-hosted-node-section py-4 border-b border-[var(--nim-border)] last:border-b-0" data-testid="self-hosted-node-section">
      <h4 className={headingClass}>Your own server</h4>
      <p className={hintClass}>
        Run a Nimbalyst node on a server you control, such as a VPS. Nimbalyst exports a settings
        folder you copy to the server; the server then appears in the machine picker like any other
        device. The server name is sent to the sync server in plain text.
      </p>

      <div className="flex flex-col gap-2 mt-3 max-w-sm">
        <input
          type="text"
          className={inputClass}
          placeholder="Name, for example my-vps"
          aria-label="Server name"
          maxLength={64}
          value={name}
          onChange={(event) => setName(event.target.value)}
          data-testid="self-hosted-node-name"
        />
        <input
          type="text"
          className={inputClass}
          placeholder="/home/you/nimbalyst-node"
          aria-label="Server directory"
          value={serverDir}
          onChange={(event) => setServerDir(event.target.value)}
          data-testid="self-hosted-node-dir"
        />
        <div>
          <button
            className={buttonClass}
            onClick={() => void handleExport()}
            disabled={!canSubmit}
            data-testid="self-hosted-node-add"
          >
            {exporting ? 'Preparing…' : 'Add your own server'}
          </button>
        </div>
      </div>
      {!workspacePath && (
        <p className={`${hintClass} mt-2`}>Open a project to add a server for it.</p>
      )}
      {exportError && <ErrorNote error={exportError} testId="self-hosted-node-export-error" />}

      {exported && (
        <div
          className="mt-4 p-3 rounded-lg border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)]"
          data-testid="self-hosted-node-result"
        >
          <p className="text-[13px] text-[var(--nim-text)] mb-1">
            Settings folder saved to{' '}
            <code className="break-all" data-testid="self-hosted-node-bundle-dir">{exported.bundleDir}</code>
          </p>
          <p className="text-[12px] text-[var(--nim-warning)] mb-3" data-testid="self-hosted-node-warning">
            This folder contains your sync key — delete it after copying.
          </p>
          <ol className="flex flex-col gap-3">
            {installCommands(exported.bundleDir, exported.record.serverDir).map((step) => (
              <li key={step.label}>
                <p className={hintClass}>{step.label}</p>
                <pre
                  className="mt-1 p-2 text-[12px] rounded-md bg-[var(--nim-bg)] border border-[var(--nim-border)] text-[var(--nim-text)] overflow-x-auto select-text"
                  data-testid="self-hosted-node-command"
                >
                  {step.command}
                </pre>
              </li>
            ))}
          </ol>
        </div>
      )}

      {listError && <ErrorNote error={listError} testId="self-hosted-node-list-error" />}

      {records.length > 0 && (
        <ul className="flex flex-col gap-2 mt-4" data-testid="self-hosted-node-list">
          {records.map((record) => {
            const confirming = confirmingId === record.deviceId;
            const removing = removingId === record.deviceId;
            return (
              <li
                key={record.deviceId}
                className="p-3 rounded-lg border border-[var(--nim-border)]"
                data-testid={`self-hosted-node-record-${record.deviceId}`}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[13px] text-[var(--nim-text)] truncate">{record.name}</p>
                    <p className="text-[12px] text-[var(--nim-text-muted)] break-all">{record.serverDir}</p>
                  </div>
                  <button
                    className={dangerButtonClass}
                    disabled={confirming || removingId !== null}
                    onClick={() => setConfirmingId(record.deviceId)}
                    data-testid={`self-hosted-node-remove-${record.deviceId}`}
                  >
                    Remove
                  </button>
                </div>
                {confirming && (
                  <div
                    className="mt-3 p-3 rounded-lg border border-[var(--nim-error)] bg-[var(--nim-bg-secondary)]"
                    data-testid="self-hosted-node-remove-confirm"
                  >
                    <p className="text-[13px] text-[var(--nim-text)]">
                      Remove <strong>{record.name}</strong>? Its credential is revoked and the node
                      stops at its next token refresh. Files on the server are not deleted.
                    </p>
                    <div className="flex items-center gap-2 mt-3">
                      <button
                        className={dangerButtonClass}
                        disabled={removing}
                        onClick={() => void handleRemove(record.deviceId)}
                        data-testid="self-hosted-node-remove-confirmed"
                      >
                        {removing ? 'Removing…' : `Remove ${record.name}`}
                      </button>
                      <button
                        className={buttonClass}
                        disabled={removing}
                        onClick={() => setConfirmingId(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {removeError && <ErrorNote error={removeError} testId="self-hosted-node-remove-error" />}
    </section>
  );
}
