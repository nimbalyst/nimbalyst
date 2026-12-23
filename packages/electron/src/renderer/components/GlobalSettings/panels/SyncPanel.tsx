import { track } from '../../../analytics/track';
import { refreshOrganizationDirectory } from '../../../store/listeners/stytchAuthListeners';
import { organizationDirectoryStateAtom } from '../../../store/atoms/settingsDomains';
import React, { useState, useEffect } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import {
  syncConfigAtom,
  setSyncConfigAtom,
  syncPreferencesOf,
} from '../../../store/atoms/appSettings';
import { organizationDirectoryAtom, personalAccountsAtom } from '../../../store/atoms/settingsDomains';
import { stytchAuthAtom } from '../../../store/atoms/stytchAuth';
import { dialogRef, useDialog } from '../../../contexts/DialogContext';
import { DIALOG_IDS } from '../../../dialogs';
import { AccountLoginForm } from '../../Accounts/AccountLoginForm';
import { AccountOrgList } from './AccountOrgList';
import { groupOrganizationsByAccount } from './accountOrganizations';
import { settingAnchor } from '../../Settings/settingsControls';

// SyncConfig is now exported from appSettings.ts
// Re-export for backward compatibility
export type { SyncConfig } from '../../../store/atoms/appSettings';

// NOTE: Props have been removed - SyncPanel now uses Jotai atoms directly.
// The component is self-contained and doesn't need external config management.

/**
 * Settings > Account > Accounts: signed-in personal accounts, their
 * organizations, and the danger zone. The Mobile App page (pairing, devices,
 * mobile projects) lives in components/MobileApp/MobileAppPanel.
 */
export function SyncPanel() {
  const { confirm } = useDialog();
  const isDevelopment = import.meta.env.DEV;

  // Sync config from Jotai atom
  const [config, setConfig] = useAtom(syncConfigAtom);
  const [, updateConfig] = useAtom(setSyncConfigAtom);

  // Only honor config.environment in dev builds - production always uses production sync
  // Default to production even in dev builds (user must explicitly switch to development)
  const effectiveEnvironment = isDevelopment ? config.environment : undefined;
  const currentEnvironment = effectiveEnvironment || 'production';

  const [, setAuthError] = useState<string | null>(null);
  const stytchAuth = useAtomValue(stytchAuthAtom) ?? { isAuthenticated: false, user: null };

  // Personal account and profile state stay separate from organization state.
  const [allAccounts, setAllAccounts] = useAtom(personalAccountsAtom);
  const organizationDirectory = useAtomValue(organizationDirectoryAtom);
  const organizationDirectoryState = useAtomValue(organizationDirectoryStateAtom);
  const refreshingOrganizations = organizationDirectoryState.status === 'loading';
  // One bucket per signed-in login, in the same order as `allAccounts`, so each
  // account row can render its own organizations inline beneath it.
  const accountOrganizationGroups = React.useMemo(
    () => groupOrganizationsByAccount(allAccounts, organizationDirectory),
    [allAccounts, organizationDirectory],
  );

  const handleRefreshOrganizations = () => refreshOrganizationDirectory();

  // Account deletion state
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const isStytchAvailable = !!window.electronAPI?.stytch;

  // One stored account is the common case, and it has nothing to choose between.
  // The row then drops every comparison affordance (avatar, sync-account
  // highlight and badge, per-account grouping) and reads as a plain
  // "Signed in as ..." line. Nothing is removed — the multi-account chrome comes
  // back the moment a second account exists.
  const isSingleAccount = allAccounts.length === 1;

  // Load accounts list
  const loadAccounts = async () => {
    if (!window.electronAPI?.stytch?.getAccounts) return;
    try {
      const accts = await window.electronAPI.stytch.getAccounts();
      setAllAccounts(accts || []);
    } catch (err) {
      console.warn('Failed to load accounts:', err);
    }
  };

  // Validate the sync account server-side. Centralized Stytch listeners own
  // auth/account state and refresh the atoms used by this panel.
  useEffect(() => {
    if (stytchAuth.isAuthenticated) void window.electronAPI?.stytch?.refreshSession();
  }, [stytchAuth.isAuthenticated]);

  // Environment switch handler (dev only)
  // Saves config immediately so auth endpoints use the correct server
  const handleEnvironmentSwitch = async (newEnv: 'development' | 'production') => {
    // Build new config with environment - serverUrl is derived by the backend from environment
    // Don't set serverUrl explicitly to avoid stale persisted values
    // Preferences only: sync:set-config never carries project scope or on/off.
    const newConfig = syncPreferencesOf({ ...config, environment: newEnv, serverUrl: '' });

    // Update atom (will trigger debounced persistence, but we also save immediately below)
    updateConfig({ environment: newEnv, serverUrl: '' });

    // Save immediately so main process has correct config for auth
    // (This bypasses debounce because auth needs the config right away)
    try {
      await window.electronAPI.invoke('sync:set-config', newConfig);
    } catch (err) {
      console.error('Failed to save sync config:', err);
      setAuthError(`Failed to save config: ${err}`);
      return;
    }

    // Switch Stytch environment (this will sign out the user)
    if (!window.electronAPI?.stytch?.switchEnvironment) {
      console.error('Stytch API not available - cannot switch environment');
      setAuthError('Stytch API not available. Try restarting the app.');
      return;
    }

    try {
      await window.electronAPI.stytch.switchEnvironment(newEnv);
    } catch (err) {
      console.error('Failed to switch Stytch environment:', err);
      setAuthError(`Failed to switch environment: ${err}`);
    }
  };

  const handleSignOut = async () => {
    if (!window.electronAPI?.stytch) return;
    try {
      let result = await window.electronAPI.stytch.signOut();
      if (result.requiresOfflinePurgeConfirmation) {
        const count = result.pendingDocumentCount ?? 0;
        const approved = await confirm({
          title: 'Delete unsynced offline work?',
          message: `You have unsynced offline edits or attachments in ${count} ${count === 1 ? 'document' : 'documents'}. Signing out will permanently delete that local work.`,
          confirmLabel: 'Sign out and delete',
          cancelLabel: 'Cancel',
          destructive: true,
        });
        if (!approved) return;
        result = await window.electronAPI.stytch.signOut(true);
      }
      if (result.success) track('sync_sign_out');
    } catch (err) {
      console.error('Sign out error:', err);
    }
  };

  const handleAddAccount = async () => {
    track('sync_add_account');
    dialogRef.current?.open(DIALOG_IDS.ACCOUNT_LOGIN, { mode: 'add-account' });
  };

  const handleRemoveAccount = async (personalOrgId: string) => {
    if (!window.electronAPI?.stytch?.removeAccount) return;
    try {
      let result = await window.electronAPI.stytch.removeAccount(personalOrgId);
      if (result.requiresOfflinePurgeConfirmation) {
        const count = result.pendingDocumentCount ?? 0;
        const approved = await confirm({
          title: 'Remove account and delete unsynced work?',
          message: `This account has unsynced offline edits or attachments in ${count} ${count === 1 ? 'document' : 'documents'}. Removing it will permanently delete that local work.`,
          confirmLabel: 'Remove and delete',
          cancelLabel: 'Cancel',
          destructive: true,
        });
        if (!approved) return;
        result = await window.electronAPI.stytch.removeAccount(personalOrgId, true);
      }
      if (result.success) {
        track('sync_remove_account');
        loadAccounts();
      }
    } catch (err) {
      console.error('Remove account error:', err);
    }
  };

  const handleDeleteAccount = async () => {
    if (!window.electronAPI?.stytch) return;
    setDeleteLoading(true);
    setDeleteError(null);
    track('account_deletion_confirmed');
    try {
      const result = await window.electronAPI.stytch.deleteAccount(config.personalOrgId);
      if (result.success) {
        track('account_deletion_completed');
        setShowDeleteConfirm(false);
        setDeleteConfirmText('');
      } else {
        track('account_deletion_failed', { error: result.error });
        setDeleteError(result.error || 'Failed to delete account');
      }
    } catch (err) {
      track('account_deletion_failed', { error: String(err) });
      setDeleteError(String(err));
    } finally {
      setDeleteLoading(false);
    }
  };

  return (
    <div className="personal-sync-panel provider-panel flex flex-col" data-component="SyncPanel" data-testid="personal-sync-accounts">
      {/* Header */}
      <div className="provider-panel-header mb-5 pb-4 border-b border-[var(--nim-border)]">
        <h3 className="provider-panel-title text-xl font-semibold leading-tight mb-1.5 text-[var(--nim-text)]">Accounts</h3>
        <p className="provider-panel-description text-[13px] leading-relaxed text-[var(--nim-text-muted)]">Manage signed-in personal accounts and choose the one used for personal/mobile sync.</p>
      </div>

      {/* Environment Toggle - Dev Only */}
      {/*{isDevelopment && (*/}
      {false && (
        <div className="provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)] last:border-b-0 last:mb-0 last:pb-0">
          <h4 className="provider-panel-section-title text-base font-semibold mb-3 text-[var(--nim-text)]">Environment (Dev Only)</h4>
          <div className="flex gap-2">
            <button
              onClick={() => handleEnvironmentSwitch('development')}
              className={`flex-1 px-3 py-2 text-xs border border-nim rounded-md cursor-pointer ${
                currentEnvironment === 'development'
                  ? 'bg-nim-primary text-nim-on-primary font-semibold'
                  : 'bg-nim-secondary text-nim-muted font-normal'
              }`}
            >
              Development
            </button>
            <button
              onClick={() => handleEnvironmentSwitch('production')}
              className={`flex-1 px-3 py-2 text-xs border border-nim rounded-md cursor-pointer ${
                currentEnvironment === 'production'
                  ? 'bg-nim-primary text-nim-on-primary font-semibold'
                  : 'bg-nim-secondary text-nim-muted font-normal'
              }`}
            >
              Production
            </button>
          </div>
          <p className="text-[11px] text-nim-faint mt-1.5 mb-0">
            {currentEnvironment === 'development'
              ? 'Using test Stytch + localhost:8790'
              : 'Using live Stytch + sync.nimbalyst.com'}
          </p>
        </div>
      )}

      {/* Account Section */}
      <div className="sync-account-section provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)] last:border-b-0 last:mb-0 last:pb-0">
        {allAccounts.length === 0 && organizationDirectoryState.status !== 'signed-out' && !organizationDirectoryState.complete && (
          <div className="sync-account-directory-status mb-3 text-sm text-nim-muted" role="status">
            {refreshingOrganizations ? 'Loading accounts and organizations…' : organizationDirectoryState.error}
            {!refreshingOrganizations && <button type="button" className="ml-2" onClick={handleRefreshOrganizations}>Retry</button>}
          </div>
        )}
        {allAccounts.length > 0 ? (
          <div className="sync-account-list flex flex-col gap-2" data-single-account={isSingleAccount || undefined}>
            <div className="sync-account-list-header flex items-center justify-between">
              <h4 className="m-0 text-[13px] font-semibold text-[var(--nim-text)]">
                {isSingleAccount ? 'Account and organizations' : 'Accounts and organizations'}
              </h4>
              <button
                type="button"
                onClick={handleRefreshOrganizations}
                disabled={refreshingOrganizations}
                className="rounded border border-[var(--nim-border)] bg-transparent px-2 py-0.5 text-[11px] text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] disabled:cursor-wait"
                data-testid="sync-organizations-refresh"
              >
                {refreshingOrganizations ? 'Refreshing…' : 'Refresh'}
              </button>
            </div>
            {allAccounts.map((account, accountIndex) => {
              const isSyncAccount = account.isSyncAccount || account.personalOrgId === config.personalOrgId;
              // "This is the one sync uses" only says something when there is
              // another account it could have been.
              const showsSyncAccountEmphasis = isSyncAccount && !isSingleAccount;
              const isExpired = account.sessionStatus === 'expired';

              return (
                <article
                  key={account.personalOrgId}
                  className={`sync-account-row flex flex-col rounded-lg border p-2.5 ${
                    showsSyncAccountEmphasis
                      ? 'border-[var(--nim-primary)] bg-[color-mix(in_srgb,var(--nim-primary)_8%,transparent)]'
                      : 'border-[var(--nim-border)] bg-[var(--nim-bg-secondary)]'
                  }`}
                  data-testid="sync-account-row"
                >
                  <div className="sync-account-identity flex items-center gap-3">
                    {!isSingleAccount && (
                      <div className={`sync-account-avatar flex size-9 shrink-0 items-center justify-center rounded-full text-sm font-semibold ${
                        isSyncAccount
                          ? 'bg-[var(--nim-primary)] text-[var(--nim-on-primary)]'
                          : 'bg-[var(--nim-bg-tertiary)] text-[var(--nim-text)]'
                      }`}>
                        {(account.email?.[0] || '?').toUpperCase()}
                      </div>
                    )}
                    <div className="sync-account-summary min-w-0 flex-1 select-text">
                      <div className="truncate text-[13px] text-[var(--nim-text)]">
                        {isSingleAccount ? (
                          <>
                            <span className="text-[var(--nim-text-muted)]">Signed in as </span>
                            <span className="font-medium">{account.email}</span>
                          </>
                        ) : (
                          <span className="font-medium">{account.email}</span>
                        )}
                      </div>
                      {(showsSyncAccountEmphasis || isExpired) && (
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--nim-text-muted)]">
                          {showsSyncAccountEmphasis && (
                            <span className="rounded-full bg-[var(--nim-primary)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--nim-on-primary)]">
                              Used for sync
                            </span>
                          )}
                          {isExpired && (
                            <span className="rounded-full bg-[var(--nim-warning-bg)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--nim-warning)]">
                              Session expired
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="sync-account-actions flex shrink-0 items-center gap-1.5">
                      {account.sessionStatus === 'expired' && (
                        <button
                          type="button"
                          onClick={() => dialogRef.current?.open(DIALOG_IDS.ACCOUNT_LOGIN, { mode: 'reauth', account })}
                          className="rounded border border-[var(--nim-warning)] bg-transparent px-2.5 py-1.5 text-xs text-[var(--nim-warning)] hover:bg-[var(--nim-bg-hover)]"
                        >
                          Reconnect
                        </button>
                      )}
                      {!isSyncAccount && account.sessionStatus !== 'expired' && (
                        <button
                          type="button"
                          onClick={async () => {
                            const result = await window.electronAPI?.stytch?.setSyncAccount(account.personalOrgId);
                            if (!result?.success) return;
                            const freshConfig = await window.electronAPI.invoke('sync:get-config');
                            if (freshConfig) setConfig(freshConfig);
                            await loadAccounts();
                          }}
                          className="rounded border border-[var(--nim-border)] bg-transparent px-2.5 py-1.5 text-xs text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)]"
                        >
                          Set as sync account
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleRemoveAccount(account.personalOrgId)}
                        className="rounded border border-[var(--nim-border)] bg-transparent px-2.5 py-1.5 text-xs text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)]"
                      >
                        Sign out
                      </button>
                    </div>
                  </div>
                  {/* Indented under its login only when there is more than one
                      login to attribute organizations to. */}
                  <AccountOrgList group={accountOrganizationGroups[accountIndex]} indented={!isSingleAccount} />
                </article>
              );
            })}
            {/* Settings is the only place an account can be added. With one
                account that stays a quiet text action rather than a call to
                action for a feature most people never need. */}
            {isSingleAccount ? (
              <button
                type="button"
                onClick={handleAddAccount}
                className="sync-add-account-button self-start border-none bg-transparent p-0 text-[11px] text-[var(--nim-text-muted)] underline-offset-2 hover:text-[var(--nim-text)] hover:underline"
                data-testid="sync-add-account"
              >
                Add another account
              </button>
            ) : (
              <button
                type="button"
                onClick={handleAddAccount}
                className="sync-add-account-button flex items-center justify-center gap-2 rounded-lg border border-dashed border-[var(--nim-border)] bg-transparent px-3 py-2 text-xs text-[var(--nim-text-muted)] transition-colors hover:bg-[var(--nim-bg-hover)] hover:text-[var(--nim-text)]"
                data-testid="sync-add-account"
              >
                <MaterialSymbol icon="person_add" size={16} />
                Add account
              </button>
            )}
          </div>
        ) : isStytchAvailable ? (
          <AccountLoginForm mode="first-sign-in" />
        ) : (
          <div className="sync-auth-unavailable rounded-lg bg-[var(--nim-bg-secondary)] p-4 text-center text-xs text-[var(--nim-text-muted)]">
            Restart the app to enable authentication.
          </div>
        )}
      </div>
      {/* Delete Account */}
      {stytchAuth.isAuthenticated && (
        <div {...settingAnchor('account.delete')} className="sync-account-section provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)] last:border-b-0 last:mb-0 last:pb-0">
          <h4 className="provider-panel-section-title text-[15px] font-semibold mb-2 text-[var(--nim-text)]">Danger Zone</h4>
          {!showDeleteConfirm ? (
            <button
              onClick={() => {
                track('account_deletion_started');
                setShowDeleteConfirm(true);
                setDeleteError(null);
              }}
              className="px-4 py-2 text-[13px] bg-transparent border border-red-500/40 rounded-md text-red-500 cursor-pointer hover:bg-red-500/10"
            >
              Delete Account
            </button>
          ) : (
            <div className="p-4 bg-nim-secondary rounded-lg border border-red-500/30">
              <p className="text-[13px] text-nim-muted m-0 mb-3">
                This will permanently delete the selected personal account{config.personalOrgId ? ` (${config.personalOrgId})` : ''} and its synced data, including sessions, shared links, and device pairings. Team organization data is separate. This cannot be undone.
              </p>
              <p className="text-[12px] text-nim-faint m-0 mb-2">
                Type <strong className="text-nim">DELETE</strong> to confirm:
              </p>
              <input
                type="text"
                value={deleteConfirmText}
                onChange={(e) => setDeleteConfirmText(e.target.value)}
                placeholder="DELETE"
                className="w-full px-3 py-2 mb-3 border border-nim rounded-md bg-nim text-nim text-[13px]"
                disabled={deleteLoading}
                autoFocus
              />
              {deleteError && (
                <p className="text-red-500 text-xs mb-3 m-0">{deleteError}</p>
              )}
              <div className="flex gap-2">
                <button
                  onClick={handleDeleteAccount}
                  disabled={deleteConfirmText !== 'DELETE' || deleteLoading}
                  className={`px-4 py-2 text-[13px] border-none rounded-md text-white font-medium ${
                    deleteConfirmText === 'DELETE' && !deleteLoading
                      ? 'bg-red-600 cursor-pointer hover:bg-red-700'
                      : 'bg-red-600/40 cursor-not-allowed'
                  }`}
                >
                  {deleteLoading ? 'Deleting...' : 'Delete Account'}
                </button>
                <button
                  onClick={() => {
                    setShowDeleteConfirm(false);
                    setDeleteConfirmText('');
                    setDeleteError(null);
                  }}
                  disabled={deleteLoading}
                  className="px-4 py-2 text-[13px] bg-transparent border border-nim rounded-md text-nim-muted cursor-pointer hover:bg-nim-hover"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}

    </div>
  );
}
