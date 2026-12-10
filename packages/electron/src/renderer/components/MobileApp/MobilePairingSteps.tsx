import React, { useEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';

import type { PersonalSyncDevice } from '../../../main/services/PersonalSyncDevicesService';
import { track } from '../../analytics/track';
import { syncConfigAtom, type SyncConfig } from '../../store/atoms/appSettings';
import { stytchAuthAtom } from '../../store/atoms/stytchAuth';
import { personalAccountsAtom } from '../../store/atoms/settingsDomains';
import { AccountLoginForm } from '../Accounts/AccountLoginForm';
import {
  MobileProjectChecklist,
  MobileProjectSelectAll,
  mobileProjectSelectionSummary,
} from './MobileProjectChecklist';
import { MOBILE_APP_STORE_URL, MobilePairingCode, type MobilePairingSurface } from './MobilePairingCode';
import { derivePairingStepStates, type PairingStepState } from './mobilePairingState';
import type { MobileProjectSync } from './useMobileProjectSync';

export const SIGN_IN_REASON = (
  <>
    Your phone finds this computer through your Nimbalyst account, so both sign in to the same one.{' '}
    <strong className="font-medium text-[var(--nim-text)]">
      Session content is encrypted with a key that only travels in the QR code in step 3.
    </strong>
  </>
);

/** The signed-in email: the sync account's, falling back to the auth snapshot. */
export function useSignedInEmail(): string | null {
  const accounts = useAtomValue(personalAccountsAtom);
  const auth = useAtomValue(stytchAuthAtom);
  const syncAccount = accounts.find((account) => account.isSyncAccount) ?? accounts[0];
  return syncAccount?.email ?? auth?.user?.emails?.[0]?.email ?? null;
}

/**
 * Asks main to select the current workspace for the phone if this install has
 * never made that decision. Main owns the rule and an install-wide marker
 * (`sync:preselect-mobile-project-once`) and is idempotent, so this runs on
 * every signed-in mount; StrictMode's double effect is harmless.
 */
function useOneTimeWorkspacePreselect(signedIn: boolean, workspacePath: string | null | undefined): void {
  const setConfig = useSetAtom(syncConfigAtom);
  useEffect(() => {
    if (!signedIn || !workspacePath) return;
    void (async () => {
      try {
        const result = await window.electronAPI.invoke('sync:preselect-mobile-project-once', workspacePath) as {
          success: boolean;
          selected: boolean;
          config: Partial<SyncConfig> | null;
        };
        // Global state: applied even if this view unmounted meanwhile.
        if (result?.config) setConfig((prev) => ({ ...prev, ...result.config }));
        if (result?.success && result.selected) track('sync_enabled', { projectCount: 1 });
      } catch (error) {
        console.warn('[MobilePairingSteps] Pre-selecting the current project failed:', error);
      }
    })();
  }, [signedIn, workspacePath, setConfig]);
}

function StepBadge({ state, index }: { state: PairingStepState; index: number }) {
  const tone = state === 'active'
    ? 'border-[var(--nim-primary)] bg-[var(--nim-primary)] text-[var(--nim-on-primary)]'
    : state === 'done'
      ? 'border-[var(--nim-success)] bg-[color-mix(in_srgb,var(--nim-success)_14%,transparent)] text-[var(--nim-success)]'
      : 'border-[var(--nim-border)] text-[var(--nim-text-faint)]';
  return (
    <span className={`mobile-pairing-step-badge flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-full border-[1.5px] text-xs font-semibold ${tone}`}>
      {state === 'done' ? <MaterialSymbol icon="check" size={14} /> : index}
    </span>
  );
}

function Step({
  index,
  state,
  last = false,
  title,
  summary,
  action,
  children,
  testId,
}: {
  index: number;
  state: PairingStepState;
  last?: boolean;
  title: React.ReactNode;
  summary?: React.ReactNode;
  action?: React.ReactNode;
  children?: React.ReactNode;
  testId: string;
}) {
  return (
    <li className="mobile-pairing-step flex gap-3.5" data-testid={testId} data-step-state={state}>
      <div className="mobile-pairing-step-rail flex w-[26px] shrink-0 flex-col items-center">
        <StepBadge state={state} index={index} />
        {!last && <span className="my-1 min-h-[14px] w-[1.5px] flex-1 bg-[var(--nim-border)]" />}
      </div>
      <div className={`mobile-pairing-step-main min-w-0 flex-1 ${last ? '' : 'pb-5'}`}>
        <div className="mobile-pairing-step-head flex min-h-[26px] flex-wrap items-center gap-2.5">
          <span className={`text-[15px] ${state === 'pending' ? 'font-medium text-nim-faint' : 'font-semibold text-nim'}`}>{title}</span>
          {summary && <span className="select-text text-xs text-nim-muted">{summary}</span>}
          {action && <span className="ml-auto">{action}</span>}
        </div>
        {children}
      </div>
    </li>
  );
}

/**
 * The three setup steps: sign in, choose projects, scan the code. Used by the
 * Mobile App settings page and the "Connect your phone" dialog. The host owns
 * `sync` (one `useMobileProjectSync` per page) so doc-sync status survives the
 * switch to the management view.
 */
export function MobilePairingSteps({
  workspacePath,
  sync,
  onPaired,
  phoneConnected = false,
  surface,
}: {
  workspacePath?: string | null;
  sync: MobileProjectSync;
  onPaired: (device: PersonalSyncDevice) => void;
  /** Set by the host once `onPaired` fired, to mark step 3 done. */
  phoneConnected?: boolean;
  surface: Extract<MobilePairingSurface, 'settings-setup' | 'dialog'>;
}) {
  const auth = useAtomValue(stytchAuthAtom);
  const signedIn = !!auth?.isAuthenticated;
  const email = useSignedInEmail();
  useOneTimeWorkspacePreselect(signedIn, workspacePath);

  // Every enabled project counts, listed in recents or not.
  const selectedCount = sync.enabledProjects.length;
  const showsCode = signedIn && selectedCount > 0 && !phoneConnected;
  // Signed out, retained selections can still be changed here.
  const showsChecklist = signedIn || sync.enabledProjects.length > 0;
  const states = derivePairingStepStates({ signedIn, selectedProjectCount: selectedCount, phoneConnected });
  const workspaceName = workspacePath
    ? sync.projects.find((project) => project.path === workspacePath)?.name
      ?? workspacePath.split(/[\\/]/).filter(Boolean).pop()
    : null;
  const isStytchAvailable = !!window.electronAPI?.stytch;

  return (
    <ol className="mobile-pairing-steps m-0 flex list-none flex-col p-0" data-testid="mobile-pairing-steps">
      <Step
        index={1}
        state={states.signIn}
        testId="mobile-pairing-step-sign-in"
        title={signedIn ? 'Signed in' : 'Sign in to Nimbalyst'}
        summary={signedIn && email ? <>as <strong className="font-medium text-nim">{email}</strong></> : undefined}
      >
        {!signedIn && (
          <div className="mobile-pairing-step-card mt-2.5 rounded-lg border border-nim bg-nim-secondary p-4">
            {isStytchAvailable ? (
              <AccountLoginForm mode="first-sign-in" variant="inline" reason={SIGN_IN_REASON} />
            ) : (
              <p className="m-0 text-xs text-nim-muted">Restart the app to enable authentication.</p>
            )}
          </div>
        )}
      </Step>

      <Step
        index={2}
        state={states.projects}
        testId="mobile-pairing-step-projects"
        title="Choose projects for your phone"
        summary={showsChecklist ? mobileProjectSelectionSummary(sync) : undefined}
        action={showsChecklist ? <MobileProjectSelectAll sync={sync} /> : undefined}
      >
        {showsChecklist ? (
          <div className="mt-2.5">
            <MobileProjectChecklist sync={sync} currentWorkspacePath={workspacePath} />
          </div>
        ) : workspaceName ? (
          <p className="m-0 mt-0.5 text-xs text-nim-faint">
            {workspaceName} will be selected to start. You can change this any time.
          </p>
        ) : null}
      </Step>

      <Step
        index={3}
        state={states.scan}
        last
        testId="mobile-pairing-step-scan"
        title={states.scan === 'active' ? 'Scan this code with your phone' : 'Scan a QR code with your phone'}
        // The code's own links include the App Store; otherwise it sits here
        // in every state.
        action={!showsCode ? (
          <button
            type="button"
            className="mobile-pairing-app-store rounded border border-nim bg-nim-tertiary px-2.5 py-1 text-[11px] font-medium text-nim hover:bg-nim-hover"
            onClick={() => window.electronAPI.openExternal(MOBILE_APP_STORE_URL)}
          >
            Get the app on the App Store
          </button>
        ) : undefined}
      >
        {!signedIn ? (
          <p className="m-0 mt-0.5 text-xs text-nim-faint">You can install the app now while you sign in here.</p>
        ) : selectedCount === 0 ? (
          <p className="m-0 mt-0.5 text-xs text-nim-faint" data-testid="mobile-pairing-choose-project-first">
            Choose at least one project above first. The code appears here.
          </p>
        ) : showsCode ? (
          <div className="mobile-pairing-step-card mt-2.5 rounded-lg border border-nim bg-nim-secondary p-4">
            <MobilePairingCode email={email} onConnected={onPaired} surface={surface} />
          </div>
        ) : null}
      </Step>
    </ol>
  );
}
