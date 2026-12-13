import React, { useEffect, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';

import type { PersonalSyncDevice } from '../../../main/services/PersonalSyncDevicesService';
import { track } from '../../analytics/track';
import { syncConfigAtom, type SyncConfig } from '../../store/atoms/appSettings';
import { stytchAuthAtom } from '../../store/atoms/stytchAuth';
import { personalAccountsAtom } from '../../store/atoms/settingsDomains';
import { AccountLoginForm } from '../Accounts/AccountLoginForm';
import { resolveProjectSyncMode } from '../../../shared/sync/projectSyncMode';
import { MobileProjectModeChoice } from './MobileProjectModeChoice';
import {
  MOBILE_APP_STORE_URL,
  MobilePairingCode,
  MobilePairingKeyNote,
  type MobilePairingSurface,
} from './MobilePairingCode';
import { derivePairingStepStates, type PairingStepState } from './mobilePairingState';
import type { MobileProjectSync } from './useMobileProjectSync';

export const SIGN_IN_REASON = (
  <>
    Your phone finds this computer through your Nimbalyst account, so both sign in to the same one.{' '}
    <strong className="font-medium text-[var(--nim-text)]">
      Your sessions are end-to-end encrypted with a key that never reaches our servers.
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
 * Asks main to make the one-time setup decision for this install (a new setup
 * starts in All projects mode). Main owns the rule and an install-wide marker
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
        // Main's returned config replaces the atom's copy, `enabled` included.
        if (result?.config) setConfig((prev) => ({ ...prev, ...result.config }));
        if (result?.success && result.selected) {
          const mode = resolveProjectSyncMode(result.config);
          track('sync_enabled', {
            projectCount: mode === 'all' ? 0 : result.config?.enabledProjects?.length ?? 0,
            mode,
          });
        }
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

function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function countProjects(count: number): string {
  return `${count} ${count === 1 ? 'project' : 'projects'}`;
}

/** What the phone will show, in the words of the line under the setup card. */
export function phoneProjectsSummary(sync: Pick<MobileProjectSync, 'mode' | 'enabledProjects' | 'excludedProjects' | 'projects'>): string {
  if (sync.mode === 'all') {
    const excluded = sync.excludedProjects.length;
    return excluded === 0 ? 'all projects' : `all projects except ${countProjects(excluded)}`;
  }
  const selected = sync.enabledProjects;
  if (selected.length === 0) return 'no projects';
  if (selected.length > 2) return `${selected.length} selected projects`;
  return selected
    .map((path) => sync.projects.find((project) => project.path === path)?.name ?? basename(path))
    .join(' and ');
}

/**
 * The two setup steps: sign in, connect your phone. Used by the Mobile App
 * settings page and the "Connect your phone" dialog. The host owns `sync`
 * (one `useMobileProjectSync` per page) so doc-sync status survives the
 * switch to the management view. The project choice is not a step: the line
 * under the card states it and "Change" opens it in place.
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
  /** Set by the host once `onPaired` fired, to mark step 2 done. */
  phoneConnected?: boolean;
  surface: Extract<MobilePairingSurface, 'settings-setup' | 'dialog'>;
}) {
  const auth = useAtomValue(stytchAuthAtom);
  const signedIn = !!auth?.isAuthenticated;
  const email = useSignedInEmail();
  useOneTimeWorkspacePreselect(signedIn, workspacePath);
  const [choosingProjects, setChoosingProjects] = useState(false);

  const states = derivePairingStepStates({ signedIn, syncOn: sync.syncOn, phoneConnected });
  const isStytchAvailable = !!window.electronAPI?.stytch;
  // Signed out, retained project choices stay editable, as before the
  // redesign (the old checklist showed when signed in or anything was
  // selected). Based on the choices themselves, not on whether main reports
  // sync on: a stored config can be off and still hold a selection.
  const hasRetainedChoices = sync.mode === 'all'
    || sync.enabledProjects.length > 0
    || sync.excludedProjects.length > 0;
  const canEditProjects = (signedIn || hasRetainedChoices) && !phoneConnected;
  // With sync off the code cannot detect the phone, so the choice opens itself.
  const showsChoice = canEditProjects && (choosingProjects || states.connectBody === 'needs-projects');

  return (
    <ol className="mobile-pairing-steps m-0 flex list-none flex-col p-0" data-testid="mobile-pairing-steps">
      <Step
        index={1}
        state={states.signIn}
        testId="mobile-pairing-step-sign-in"
        title={signedIn ? 'Signed in' : 'Sign in'}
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
        state={states.connect}
        last
        testId="mobile-pairing-step-connect"
        title="Connect your phone"
        // Signed in, the code's instructions carry the App Store link.
        action={!signedIn ? (
          <button
            type="button"
            className="mobile-pairing-app-store border-none bg-transparent p-0 text-xs text-nim-link hover:underline"
            onClick={() => window.electronAPI.openExternal(MOBILE_APP_STORE_URL)}
          >
            Get the app on the App Store
          </button>
        ) : undefined}
      >
        {states.connectBody === 'install-hint' && (
          <p className="m-0 mt-0.5 text-xs text-nim-faint">
            Install the app while you sign in here. The pairing code appears in this step.
          </p>
        )}
        {states.connectBody === 'needs-projects' && (
          <p className="m-0 mt-0.5 text-xs text-nim-faint" data-testid="mobile-pairing-choose-project-first">
            Choose which projects your phone shows first. The code appears here.
          </p>
        )}
        {states.connectBody === 'code' && (
          <>
            <div className="mobile-pairing-step-card mt-2.5 rounded-lg border border-nim bg-nim-secondary p-4">
              <MobilePairingCode email={email} onConnected={onPaired} surface={surface} showKeyNote={false} />
            </div>
            <div className="mt-3">
              <MobilePairingKeyNote />
            </div>
          </>
        )}
        {/* With sync off the choice is already open under its own prompt, so
            the summary line and its Change toggle would only repeat it. */}
        {canEditProjects && states.connectBody !== 'needs-projects' && (
          <p className="mobile-pairing-projects-line m-0 mt-2 select-text text-xs text-nim-muted" data-testid="mobile-pairing-projects-line">
            Your phone will show <strong className="font-medium text-nim">{phoneProjectsSummary(sync)}</strong> on this computer.{' '}
            <button
              type="button"
              className="border-none bg-transparent p-0 text-nim-link hover:underline"
              onClick={() => setChoosingProjects((value) => !value)}
              aria-expanded={showsChoice}
              data-testid="mobile-pairing-change-projects"
            >
              {choosingProjects ? 'Done' : 'Change'}
            </button>
          </p>
        )}
        {showsChoice && (
          <div className="mt-2.5">
            <MobileProjectModeChoice sync={sync} currentWorkspacePath={workspacePath} />
          </div>
        )}
      </Step>
    </ol>
  );
}
