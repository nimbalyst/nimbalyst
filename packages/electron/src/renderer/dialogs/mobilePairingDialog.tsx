import React, { useState } from 'react';
import { store } from '@nimbalyst/runtime/store';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';

import type { PersonalSyncDevice } from '../../main/services/PersonalSyncDevicesService';
import { useMobileIdentityKey } from '../components/MobileApp/MobileAppPanel';
import { MobilePairingSteps } from '../components/MobileApp/MobilePairingSteps';
import { useMobileProjectSync } from '../components/MobileApp/useMobileProjectSync';
import { openSettingsCommandAtom } from '../store/atoms/settingsNavigation';

export interface MobilePairingDialogData {
  /** The current project, selected for the phone on a first-time setup. */
  workspacePath?: string | null;
}

/**
 * Steps or success for one signed-in identity. Keyed on the sync account and
 * user by the dialog, so a code, baseline or success screen generated for one
 * account never shows for another. Unmounted while the dialog is closed, so
 * reopening starts from the steps.
 */
function MobilePairingDialogBody({
  workspacePath,
  onClose,
}: {
  workspacePath?: string | null;
  onClose: () => void;
}) {
  const [pairedDevice, setPairedDevice] = useState<PersonalSyncDevice | null>(null);
  const sync = useMobileProjectSync(workspacePath);

  const openMobileSettings = () => {
    onClose();
    store.set(openSettingsCommandAtom, { category: 'account-mobile', scope: 'account', timestamp: Date.now() });
  };

  if (!pairedDevice) {
    return <MobilePairingSteps workspacePath={workspacePath} sync={sync} onPaired={setPairedDevice} surface="dialog" />;
  }

  return (
    <div className="mobile-pairing-dialog-success flex flex-col items-start gap-4" data-testid="mobile-pairing-dialog-success">
      <div className="flex items-center gap-3">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--nim-success)] text-[var(--nim-bg)]">
          <MaterialSymbol icon="check" size={18} />
        </span>
        <div>
          <div className="select-text text-[15px] font-semibold">{pairedDevice.name} connected</div>
          <div className="text-xs text-nim-muted">Your sessions are now on your phone.</div>
        </div>
      </div>
      <div className="flex w-full items-center justify-between gap-3">
        <button
          type="button"
          className="border-none bg-transparent p-0 text-xs text-nim-link hover:underline"
          onClick={openMobileSettings}
          data-testid="mobile-pairing-dialog-open-settings"
        >
          Open Settings &gt; Account &gt; Mobile App
        </button>
        <button
          type="button"
          className="rounded-md bg-nim-primary px-4 py-1.5 text-[13px] font-medium text-nim-on-primary hover:bg-nim-primary-hover"
          onClick={onClose}
        >
          Done
        </button>
      </div>
    </div>
  );
}

/**
 * "Connect your phone": the Mobile App setup steps in a dialog, so the user
 * menu and tips can start pairing without a trip through Settings.
 */
export function MobilePairingDialog({
  isOpen,
  onClose,
  data,
}: {
  isOpen: boolean;
  onClose: () => void;
  data?: MobilePairingDialogData;
}) {
  const identityKey = useMobileIdentityKey();
  if (!isOpen) return null;

  return (
    <div
      className="mobile-pairing-dialog fixed inset-0 z-[10000] flex items-center justify-center overflow-y-auto bg-black/60 p-4"
      data-component="MobilePairingDialog"
      data-testid="mobile-pairing-dialog"
      onClick={onClose}
    >
      <div
        className="mobile-pairing-dialog-content my-auto flex max-h-[90vh] w-[640px] max-w-[94vw] flex-col overflow-hidden rounded-xl border border-nim bg-nim text-nim shadow-2xl"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mobile-pairing-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mobile-pairing-dialog-header flex items-center justify-between border-b border-nim px-5 py-3.5">
          <h2 id="mobile-pairing-dialog-title" className="m-0 text-base font-semibold">Connect your phone</h2>
          <button
            type="button"
            aria-label="Close"
            className="flex h-7 w-7 items-center justify-center rounded-md border-none bg-transparent text-nim-muted hover:bg-nim-hover hover:text-nim"
            onClick={onClose}
          >
            <MaterialSymbol icon="close" size={18} />
          </button>
        </div>
        <div className="mobile-pairing-dialog-body overflow-y-auto p-5">
          <MobilePairingDialogBody key={identityKey} workspacePath={data?.workspacePath} onClose={onClose} />
        </div>
      </div>
    </div>
  );
}
