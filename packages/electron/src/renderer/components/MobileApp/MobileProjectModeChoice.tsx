import React, { useCallback, useEffect, useState } from 'react';

import type { ProjectSyncMode } from '../../../shared/sync/projectSyncMode';
import { allProjectsOffer } from '../GlobalSettings/panels/projectSyncSelection';
import { MobileProjectChecklist } from './MobileProjectChecklist';
import type { MobileProjectSync } from './useMobileProjectSync';

/**
 * Feature-usage key recording that the one-time "New: sync all projects."
 * offer was answered (Not now, or accepted). Feature usage is the
 * renderer-reachable, install-wide store for local UX decisions; the sync
 * config is not the place for it.
 */
export const ALL_PROJECTS_OFFER_DISMISSED_KEY = 'mobile_all_projects_offer_dismissed';

/** `null` while loading, so the offer never flashes for someone who dismissed it. */
export function useAllProjectsOfferDismissed(): [boolean | null, () => void] {
  const [dismissed, setDismissed] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const record = await window.electronAPI.featureUsage.get(ALL_PROJECTS_OFFER_DISMISSED_KEY);
        if (!cancelled) setDismissed(!!record);
      } catch {
        // Unknown: do not show an offer we cannot remember dismissing.
        if (!cancelled) setDismissed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  const dismiss = useCallback(() => {
    setDismissed(true);
    void Promise.resolve(window.electronAPI.featureUsage.record(ALL_PROJECTS_OFFER_DISMISSED_KEY)).catch((error: unknown) => {
      console.warn('[MobileProjectModeChoice] Failed to remember the dismissed offer:', error);
    });
  }, []);
  return [dismissed, dismiss];
}

function ModeOption({
  mode,
  current,
  name,
  description,
  disabled,
  onChoose,
  children,
}: {
  mode: ProjectSyncMode;
  current: ProjectSyncMode;
  name: string;
  description: string;
  disabled: boolean;
  onChoose: (mode: ProjectSyncMode) => void;
  children?: React.ReactNode;
}) {
  const checked = mode === current;
  return (
    <div className="mobile-project-mode-option border-b border-[var(--nim-border)] px-3 py-2.5 last:border-b-0" data-testid={`mobile-project-mode-${mode}`}>
      <label className="flex cursor-pointer items-start gap-2.5">
        <input
          type="radio"
          name="mobile-project-mode"
          value={mode}
          checked={checked}
          disabled={disabled}
          onChange={() => onChoose(mode)}
          className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--nim-primary)]"
        />
        <span className="min-w-0">
          <span className="block text-[13px] font-medium text-nim">{name}</span>
          <span className="block text-[11px] text-nim-muted">{description}</span>
        </span>
      </label>
      {checked && children && <div className="mt-2 pl-6">{children}</div>}
    </div>
  );
}

/**
 * "Projects on your phone": All projects (every project including ones opened
 * later; unchecking one excludes it) or Only selected projects (the
 * checklist). Selected-mode setups see the All projects offer once.
 */
export function MobileProjectModeChoice({
  sync,
  currentWorkspacePath,
}: {
  sync: MobileProjectSync;
  currentWorkspacePath?: string | null;
}) {
  const [dismissed, dismiss] = useAllProjectsOfferDismissed();
  const [pending, setPending] = useState(false);
  const offer = dismissed === null
    ? null
    : allProjectsOffer({
      mode: sync.mode,
      syncOn: sync.syncOn,
      dismissed,
      knownProjects: sync.projects.map((project) => project.path),
      enabledProjects: sync.enabledProjects,
    });

  const choose = async (mode: ProjectSyncMode): Promise<boolean> => {
    setPending(true);
    try {
      return await sync.setProjectMode(mode);
    } finally {
      setPending(false);
    }
  };

  const checklist = <MobileProjectChecklist sync={sync} currentWorkspacePath={currentWorkspacePath} />;

  return (
    <div className="mobile-project-mode-choice" data-testid="mobile-project-mode-choice">
      <div className="overflow-hidden rounded-lg border border-nim bg-nim-secondary" role="radiogroup" aria-label="Projects on your phone">
        <ModeOption
          mode="all"
          current={sync.mode}
          name="All projects"
          description="Every project on this computer, including ones you open later."
          disabled={pending}
          onChoose={(mode) => void choose(mode)}
        >
          {checklist}
        </ModeOption>
        <ModeOption
          mode="selected"
          current={sync.mode}
          name="Only selected projects"
          description="Choose each project. New projects stay off your phone until you add them."
          disabled={pending}
          onChoose={(mode) => void choose(mode)}
        >
          {checklist}
        </ModeOption>
      </div>
      {sync.projectsLoadFailed && (
        <p role="alert" className="mobile-project-load-error m-0 mt-2 select-text text-[12px] text-nim-error">
          Could not load your projects, so the list may be incomplete.{' '}
          <button
            type="button"
            className="border-none bg-transparent p-0 text-[12px] text-nim-link hover:underline"
            onClick={() => void sync.retryProjects()}
            data-testid="mobile-project-load-retry"
          >
            Try again
          </button>
        </p>
      )}
      {offer && (
        <div
          className="mobile-project-all-offer mt-2.5 flex flex-wrap items-center gap-2.5 rounded-lg border border-[color-mix(in_srgb,var(--nim-primary)_40%,transparent)] bg-[color-mix(in_srgb,var(--nim-primary)_8%,transparent)] px-3 py-2.5 text-xs text-nim"
          data-testid="mobile-project-all-offer"
        >
          <div className="min-w-0 flex-1 select-text">
            <strong className="font-semibold">New: sync all projects.</strong>
            {offer.hiddenProjectCount > 0 && (
              <>
                {' '}Your phone cannot open sessions from {offer.hiddenProjectCount} other {offer.hiddenProjectCount === 1 ? 'project' : 'projects'} on this computer.
              </>
            )}
          </div>
          <button
            type="button"
            className="rounded-md bg-nim-primary px-3 py-1 text-[12px] font-medium text-nim-on-primary hover:bg-nim-primary-hover disabled:opacity-50"
            disabled={pending}
            onClick={() => {
              // The offer is used up only once the switch succeeded.
              void choose('all').then((ok) => {
                if (ok) dismiss();
              });
            }}
            data-testid="mobile-project-all-offer-accept"
          >
            Sync all projects
          </button>
          <button
            type="button"
            className="rounded border border-nim bg-transparent px-2.5 py-1 text-[12px] text-nim-muted hover:bg-nim-hover hover:text-nim"
            onClick={dismiss}
            data-testid="mobile-project-all-offer-dismiss"
          >
            Not now
          </button>
        </div>
      )}
    </div>
  );
}
