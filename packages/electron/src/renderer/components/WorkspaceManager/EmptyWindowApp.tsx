import React, { useEffect, useRef, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { StartPage } from './StartPage';
import { ErrorToastContainer } from '../ErrorToast/ErrorToast';
import { SettingsView } from '../Settings/SettingsView';
import type { SettingsDestination, SettingsScope } from '../Settings/settingsRoutes';
import { setWindowModeAtom, windowModeAtom } from '../../store/atoms/windowMode';
import { setContentModeRequestAtom } from '../../store/atoms/appCommands';
import {
  clearSettingsNavigationAtom,
  navigateToSettingsAtom,
  openSettingsCommandAtom,
  settingsNavigationAtom,
} from '../../store/atoms/settingsNavigation';
import { initDeepLinkListeners } from '../../store/listeners/deepLinkListeners';

/** This window has no project, so Settings offers only the app and account scopes. */
function withoutProjectScope(scope: SettingsScope | undefined): SettingsScope | undefined {
  return scope === 'project' ? 'application' : scope;
}

function withoutProjectDestination(destination: SettingsDestination | undefined): SettingsDestination | undefined {
  return destination?.scope === 'project' ? undefined : destination;
}

/**
 * The renderer of the empty window: a project window with no project yet.
 * Shows the start page, or app-wide Settings when something asks for it
 * ("More agents", an agent's Sign in, Settings... in the menu, a team
 * invitation that needs sign-in). Main reloads this window into the project
 * when one is chosen, so nothing here needs to survive that.
 */
export const EmptyWindowApp: React.FC = () => {
  const [initial, setInitial] = useState<{ setupPending: boolean; safeMode: boolean; firstRunPreview: boolean } | null>(null);
  const contentMode = useAtomValue(windowModeAtom);
  const setWindowMode = useSetAtom(setWindowModeAtom);
  const navigateToSettings = useSetAtom(navigateToSettingsAtom);
  const clearSettingsNavigation = useSetAtom(clearSettingsNavigationAtom);
  const settingsNavigation = useAtomValue(settingsNavigationAtom);
  const showSettings = contentMode === 'settings';

  useEffect(() => {
    let cancelled = false;
    window.electronAPI.getInitialState()
      .then((state) => {
        if (cancelled) return;
        setInitial({
          setupPending: state?.setupPending === true,
          safeMode: state?.safeMode === true,
          firstRunPreview: state?.firstRunPreview === true,
        });
      })
      .catch((error: unknown) => {
        console.error('[StartPage] Failed to read initial state:', error);
        if (!cancelled) setInitial({ setupPending: false, safeMode: false, firstRunPreview: false });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // The same deep-link consumers a project window mounts: team invitations
  // (drained now and on main's nudge), notices for links main could not route,
  // and console links. The workspace-keyed ones do nothing without a project.
  useEffect(() => initDeepLinkListeners(), []);

  // Settings... in the menu and its shortcut.
  const contentModeRequest = useAtomValue(setContentModeRequestAtom);
  const handledContentModeRequest = useRef(contentModeRequest?.version ?? null);
  useEffect(() => {
    if (!contentModeRequest || contentModeRequest.version === handledContentModeRequest.current) return;
    handledContentModeRequest.current = contentModeRequest.version;
    if (contentModeRequest.mode === 'settings') setWindowMode('settings');
  }, [contentModeRequest, setWindowMode]);

  // Requests to open a particular panel: the team-invitation sign-in, tips,
  // the Codex auth widget.
  const openSettingsCommand = useAtomValue(openSettingsCommandAtom);
  const handledOpenSettingsCommand = useRef(openSettingsCommand?.timestamp ?? null);
  useEffect(() => {
    if (!openSettingsCommand || openSettingsCommand.timestamp === handledOpenSettingsCommand.current) return;
    handledOpenSettingsCommand.current = openSettingsCommand.timestamp;
    const destination = withoutProjectDestination(openSettingsCommand.destination);
    navigateToSettings({
      category: destination?.category ?? openSettingsCommand.category,
      scope: withoutProjectScope(destination?.scope ?? openSettingsCommand.scope),
      destination,
    });
    setWindowMode('settings');
  }, [openSettingsCommand, navigateToSettings, setWindowMode]);

  // While Settings is open (a sign-in may be in progress), main opens projects
  // in a new window instead of reloading this one.
  useEffect(() => {
    void window.electronAPI.invoke('start-page:set-busy', showSettings)?.catch?.(() => {});
  }, [showSettings]);

  const closeSettings = () => {
    setWindowMode('files');
    clearSettingsNavigation();
  };

  return (
    <>
      {showSettings ? (
        <div className="empty-window-settings flex h-full flex-col bg-[var(--nim-bg)]">
          <div className="empty-window-settings-titlebar flex h-[38px] shrink-0 items-center pl-[80px] [-webkit-app-region:drag]">
            <button
              type="button"
              className="empty-window-settings-back flex cursor-pointer items-center gap-1 rounded-md border-none bg-transparent px-2 py-1 text-[13px] text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] hover:text-[var(--nim-text)] [-webkit-app-region:no-drag]"
              onClick={closeSettings}
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">arrow_back</span>
              Back to projects
            </button>
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <SettingsView
              key={settingsNavigation.key}
              workspacePath={null}
              workspaceName={null}
              initialCategory={settingsNavigation.initialCategory}
              initialScope={withoutProjectScope(settingsNavigation.initialScope)}
              initialDestination={withoutProjectDestination(settingsNavigation.destination)}
              onClose={closeSettings}
            />
          </div>
        </div>
      ) : (
        initial && <StartPage setupPending={initial.setupPending} safeMode={initial.safeMode} firstRunPreview={initial.firstRunPreview} />
      )}
      {/* Deep links main could not route and the team-invitation outcome are
          shown as toasts here when no project is open. */}
      <ErrorToastContainer />
    </>
  );
};
