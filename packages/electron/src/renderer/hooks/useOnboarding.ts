import { track } from '../analytics/track';
import { useEffect, useCallback, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { dialogRef, dialogReadyAtom } from '../contexts/DialogContext';
import { DIALOG_IDS } from '../dialogs';
import type { RosettaWarningData, MigrationConsentData } from '../dialogs';
import OnboardingService from '../services/OnboardingService';
import type { ContentMode } from '../types/WindowModeTypes';
import { setDeveloperFeatureSettingsAtom } from '../store/atoms/appSettings';
import { completeFirstRunSetupIfPending } from '../utils/onboardingCompletion';

interface UseOnboardingOptions {
  workspacePath: string | null;
  workspaceMode: boolean;
  isInitializing: boolean;
  /** Kept for the caller; nothing here switches modes any more. */
  setActiveMode?: (mode: ContentMode) => void;
}

interface UseOnboardingReturn {
  /** Check if commands toast should be shown and show it if needed */
  checkAndShowCommandsToast: () => Promise<boolean>;
}

/**
 * Onboarding work in a project window.
 *
 * - Finishes first-run setup when this install's first project opens. The
 *   setup itself is inline on the start page and never blocks.
 * - Rosetta warning (x64 build on Apple Silicon)
 * - Migration consent prompt
 * - Claude commands install toast checking
 */
export function useOnboarding({
  workspacePath,
  workspaceMode,
  isInitializing,
}: UseOnboardingOptions): UseOnboardingReturn {
  const dialogReady = useAtomValue(dialogReadyAtom);
  const updateDeveloperSettings = useSetAtom(setDeveloperFeatureSettingsAtom);
  const setupCheckedRef = useRef(false);

  // Check if we should show the Rosetta warning (x64 build on Apple Silicon)
  const checkRosettaWarning = useCallback(async () => {
    // Only run on macOS
    if (!navigator.platform.startsWith('Mac')) return;

    // Skip in Playwright tests
    if ((window as any).PLAYWRIGHT) return;

    // Only show in workspace mode windows
    if (!workspaceMode) return;

    try {
      const shouldShow = await window.electronAPI.invoke('platform:should-show-rosetta-warning');
      if (!shouldShow) return;

      if (dialogRef.current) {
        dialogRef.current.open<RosettaWarningData>(DIALOG_IDS.ROSETTA_WARNING, {
          onClose: () => {
            track('rosetta_warning_closed');
          },
          onDismiss: () => {
            track('rosetta_warning_dismissed_forever');
          },
          onDownload: () => {
            track('rosetta_warning_download_clicked');
            window.electronAPI.openExternal('https://nimbalyst.com');
          },
        });
      }
    } catch (error) {
      console.error('[useOnboarding] Error checking Rosetta warning:', error);
    }
  }, [workspaceMode]);

  // Offer to migrate a database above the automatic SQLite ceiling. Main
  // answers `show: true` to one window per launch, and only when boot decided
  // `offer_consent`; see main/database/sqlite/migrationConsentOffer.ts.
  const checkMigrationConsent = useCallback(async () => {
    if ((window as any).PLAYWRIGHT) return;
    if (!workspaceMode) return;
    try {
      const claim = (await window.electronAPI.invoke('db:migration:claim-consent-prompt')) as
        | { show: true; sourceBytesBucket: string }
        | { show: false };
      if (!claim.show || !dialogRef.current) return;
      track('migration_consent_prompt_shown', { source_bytes_bucket: claim.sourceBytesBucket });
      dialogRef.current.open<MigrationConsentData>(DIALOG_IDS.MIGRATION_CONSENT, {
        onAnswer: (accepted) => {
          track('migration_consent_prompt_answered', {
            answer: accepted ? 'accepted' : 'dismissed',
            source_bytes_bucket: claim.sourceBytesBucket,
          });
        },
      });
    } catch (error) {
      console.error('[useOnboarding] Error checking migration consent prompt:', error);
    }
  }, [workspaceMode]);

  // The first project window this install opens completes first-run setup with
  // the start page's answers, then the platform prompts run. Wait for:
  // initialization complete, dialog system ready, workspace mode.
  useEffect(() => {
    if (isInitializing || !dialogReady || !workspaceMode || setupCheckedRef.current) return;
    setupCheckedRef.current = true;

    const run = async () => {
      // Tests drive their own settings; completing setup would flip developer mode.
      if (!(window as any).PLAYWRIGHT) {
        try {
          const completed = await completeFirstRunSetupIfPending();
          if (completed) {
            // Reflect the saved mode now; the setting broadcast may arrive later.
            updateDeveloperSettings({ developerMode: completed.developerMode });
          }
        } catch (error) {
          console.error('[useOnboarding] Failed to complete first-run setup:', error);
        }
      }
      checkRosettaWarning();
      checkMigrationConsent();
    };
    void run();
  }, [isInitializing, dialogReady, workspaceMode, updateDeveloperSettings, checkRosettaWarning, checkMigrationConsent]);

  // Check and show commands toast
  const checkAndShowCommandsToast = useCallback(async (): Promise<boolean> => {
    if (!workspacePath || !workspaceMode) return false;

    // Skip in Playwright tests
    if ((window as any).PLAYWRIGHT) return false;

    try {
      const needsInstall = await OnboardingService.needsCommandInstallation(workspacePath);
      return needsInstall;
    } catch (error) {
      console.error('[useOnboarding] Error checking command installation:', error);
      return false;
    }
  }, [workspacePath, workspaceMode]);

  return {
    checkAndShowCommandsToast,
  };
}
