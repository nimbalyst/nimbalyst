/**
 * Onboarding Dialogs Registration
 *
 * Platform warnings and first-time prompts. First-run setup itself is inline on
 * the start page, not a dialog.
 * They belong to the 'onboarding' group.
 */

import React from 'react';
import { registerDialog } from '../contexts/DialogContext';
import type { DialogConfig } from '../contexts/DialogContext.types';
import { RosettaWarning } from '../components/RosettaWarning/RosettaWarning';
import { MigrationConsentDialog } from '../components/MigrationConsent/MigrationConsentDialog';
import { ExtensionProjectIntroModal } from '../components/ExtensionProjectIntroModal/ExtensionProjectIntroModal';
import { DIALOG_IDS } from './registry';

// Type definitions for dialog data

export interface RosettaWarningData {
  onClose: () => void;
  onDismiss: () => void;
  onDownload: () => void;
}

export interface MigrationConsentData {
  onAnswer: (accepted: boolean) => void;
}

export interface ExtensionProjectIntroData {
  onContinue: () => void;
  onDontShowAgain: () => void;
  onCancel: () => void;
}

// Wrapper components that bridge DialogComponentProps to the original component props

function MigrationConsentWrapper({
  isOpen,
  onClose,
  data,
}: {
  isOpen: boolean;
  onClose: () => void;
  data: MigrationConsentData;
}) {
  return <MigrationConsentDialog isOpen={isOpen} onClose={onClose} onAnswer={data.onAnswer} />;
}

function RosettaWarningWrapper({
  isOpen,
  onClose,
  data,
}: {
  isOpen: boolean;
  onClose: () => void;
  data: RosettaWarningData;
}) {
  return (
    <RosettaWarning
      isOpen={isOpen}
      onClose={() => {
        data.onClose();
        onClose();
      }}
      onDismiss={() => {
        data.onDismiss();
        onClose();
      }}
      onDownload={() => {
        data.onDownload();
        onClose();
      }}
    />
  );
}

function ExtensionProjectIntroWrapper({
  isOpen,
  onClose,
  data,
}: {
  isOpen: boolean;
  onClose: () => void;
  data: ExtensionProjectIntroData;
}) {
  return (
    <ExtensionProjectIntroModal
      isOpen={isOpen}
      onContinue={() => {
        data.onContinue();
        onClose();
      }}
      onDontShowAgain={() => {
        data.onDontShowAgain();
        onClose();
      }}
      onCancel={() => {
        data.onCancel();
        onClose();
      }}
    />
  );
}

// Register all onboarding dialogs
export function registerOnboardingDialogs() {
  registerDialog<RosettaWarningData>({
    id: DIALOG_IDS.ROSETTA_WARNING,
    group: 'onboarding',
    component:
      RosettaWarningWrapper as DialogConfig<RosettaWarningData>['component'],
    priority: 190,
  });

  registerDialog<MigrationConsentData>({
    id: DIALOG_IDS.MIGRATION_CONSENT,
    group: 'onboarding',
    component:
      MigrationConsentWrapper as DialogConfig<MigrationConsentData>['component'],
    priority: 180,
  });

  registerDialog<ExtensionProjectIntroData>({
    id: DIALOG_IDS.EXTENSION_PROJECT_INTRO,
    group: 'onboarding',
    component:
      ExtensionProjectIntroWrapper as DialogConfig<ExtensionProjectIntroData>['component'],
    priority: 205,
  });
}
