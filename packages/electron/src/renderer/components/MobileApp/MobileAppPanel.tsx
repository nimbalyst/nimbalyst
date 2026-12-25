import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';

import type {
  PersonalSyncDevice,
  PersonalSyncDevicesResult,
} from '../../../main/services/PersonalSyncDevicesService';
import { setSyncConfigAtom, syncConfigAtom } from '../../store/atoms/appSettings';
import { personalAccountsAtom, personalSyncProfilesAtom } from '../../store/atoms/settingsDomains';
import { stytchAuthAtom } from '../../store/atoms/stytchAuth';
import { DeviceInventoryPanel } from '../GlobalSettings/panels/DeviceInventoryPanel';
import { MobileProjectSelectAll, mobileProjectSelectionSummary } from './MobileProjectChecklist';
import { MobileProjectModeChoice } from './MobileProjectModeChoice';
import { MobilePairingCode } from './MobilePairingCode';
import { MobilePairingSteps, useSignedInEmail } from './MobilePairingSteps';
import { resolveMobileAppPageBlocks } from './mobilePairingState';
import { useMobileProjectSync } from './useMobileProjectSync';
import { SETTINGS_CONTROLS, settingAnchor, type SettingId } from '../Settings/settingsControls';

type PreventSleepMode = 'off' | 'always' | 'pluggedIn';

/**
 * One fetch of the device list, used only to decide setup vs management.
 * Listing devices needs sync on (main answers "Sync not configured"
 * otherwise), so with sync off there is nothing to ask.
 */
function useDeviceListForMode(enabled: boolean) {
  const [devices, setDevices] = useState<PersonalSyncDevice[] | null>(null);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);

  const load = useCallback(async () => {
    const request = ++generation.current;
    try {
      const result = (await window.electronAPI.invoke('sync:get-devices')) as PersonalSyncDevicesResult;
      if (request !== generation.current) return;
      if (result?.success) {
        setDevices(result.devices);
        setFailed(false);
      } else {
        setFailed(true);
      }
    } catch {
      if (request === generation.current) setFailed(true);
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      generation.current++;
      setDevices(null);
      setFailed(false);
      return;
    }
    void load();
    return () => {
      generation.current++;
    };
  }, [enabled, load]);

  return { devices, failed, reload: load };
}

function effectivePreventSleepMode(config: { preventSleepMode?: PreventSleepMode; preventSleepWhenSyncing?: boolean }): PreventSleepMode {
  return config.preventSleepMode ?? (config.preventSleepWhenSyncing ? 'always' : 'off');
}


/** Informational: which retained profile belongs to which login. Multi-account only. */
function ProfilesByAccount() {
  const config = useAtomValue(syncConfigAtom);
  const allAccounts = useAtomValue(personalAccountsAtom);
  const [, setPersonalSyncProfiles] = useAtom(personalSyncProfilesAtom);
  useEffect(() => {
    setPersonalSyncProfiles(config.personalSyncProfiles ?? {});
  }, [config.personalSyncProfiles, setPersonalSyncProfiles]);

  if (allAccounts.length <= 1 || !config.personalSyncProfiles || Object.keys(config.personalSyncProfiles).length === 0) {
    return null;
  }
  return (
    <section className="personal-sync-profile-groups mb-5 rounded-lg border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] p-3" data-testid="personal-sync-profile-groups">
      <h4 className="m-0 mb-2 text-sm font-semibold">Projects by personal account</h4>
      <div className="flex flex-col gap-2">
        {Object.entries(config.personalSyncProfiles).map(([personalOrgId, profile]) => {
          const account = allAccounts.find((candidate) => candidate.personalOrgId === personalOrgId);
          const isActive = config.personalOrgId === personalOrgId;
          return (
            <article key={personalOrgId} className="personal-sync-profile-group rounded border border-[var(--nim-border)] bg-[var(--nim-bg)] p-2.5" data-testid="personal-sync-profile-group">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate font-medium">{account?.email ?? personalOrgId}</span>
                <span className="text-[var(--nim-text-muted)]">{isActive ? 'Active sync account' : 'Profile retained'}</span>
              </div>
              <p className="m-0 mt-1 text-xs text-[var(--nim-text-muted)]">
                {profile.projectMode === 'all'
                  ? 'All projects'
                  : profile.enabledProjects.length > 0
                  ? profile.enabledProjects.map((projectPath) => projectPath.split(/[\\/]/).filter(Boolean).pop() ?? projectPath).join(', ')
                  : 'No mobile projects selected'}
              </p>
            </article>
          );
        })}
      </div>
    </section>
  );
}

function ConnectedBanner({
  deviceName,
  onKeepAwake,
  onDismiss,
}: {
  deviceName: string;
  /** Present only while keep-awake is Off. */
  onKeepAwake?: () => void;
  onDismiss: () => void;
}) {
  return (
    <div
      className="mobile-app-connected-banner mb-5 flex items-center gap-3 rounded-lg border border-[color-mix(in_srgb,var(--nim-success)_45%,transparent)] bg-[color-mix(in_srgb,var(--nim-success)_8%,transparent)] px-3.5 py-3"
      role="status"
      data-testid="mobile-app-connected-banner"
    >
      <span className="flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-full bg-[var(--nim-success)] text-[var(--nim-bg)]">
        <MaterialSymbol icon="check" size={16} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="select-text text-sm font-semibold text-nim">{deviceName} connected</div>
        <div className="select-text text-xs text-nim-muted">
          Your sessions are now on your phone. Prompts from the phone only get through while this computer is awake.
        </div>
      </div>
      {onKeepAwake && (
        <button
          type="button"
          className="shrink-0 rounded-md bg-nim-primary px-3 py-1 text-[12px] font-medium text-nim-on-primary hover:bg-nim-primary-hover"
          onClick={onKeepAwake}
          data-testid="mobile-app-keep-awake-plugged-in"
        >
          Keep awake when plugged in
        </button>
      )}
      <button
        type="button"
        className="rounded border border-nim bg-transparent px-2 py-0.5 text-[11px] text-nim-muted hover:bg-nim-hover hover:text-nim"
        onClick={onDismiss}
      >
        Dismiss
      </button>
    </div>
  );
}

function SettingRow({ settingId, description, children }: { settingId: SettingId; description: string; children: React.ReactNode }) {
  return (
    <div {...settingAnchor(settingId)} className="mobile-app-setting-row flex items-center justify-between gap-4">
      <div className="min-w-0">
        <div className="text-[13px] font-medium text-nim">{SETTINGS_CONTROLS[settingId].title}</div>
        <div className="mt-0.5 text-[11px] text-nim-muted">{description}</div>
      </div>
      {children}
    </div>
  );
}

const SELECT_CLASS = 'shrink-0 cursor-pointer rounded border border-nim bg-nim-secondary px-2 py-1 text-[12px] text-nim';

function pairAnotherControls({
  email,
  open,
  onToggle,
  onConnected,
}: {
  email: string | null;
  open: boolean;
  onToggle: () => void;
  onConnected: (device: PersonalSyncDevice) => void;
}) {
  return {
    button: (
      <button
        type="button"
        className="mobile-app-pair-another rounded border border-nim bg-transparent px-2 py-0.5 text-[11px] text-nim-muted hover:bg-nim-hover hover:text-nim"
        onClick={onToggle}
        aria-expanded={open}
        data-testid="mobile-app-pair-another"
      >
        {open ? 'Cancel pairing' : 'Pair another device'}
      </button>
    ),
    card: open ? (
      <div className="mobile-app-pair-another-card mb-3 rounded-lg border border-nim bg-nim-secondary p-4">
        <h5 className="m-0 mb-3 text-[13px] font-semibold text-nim">Scan this code with your phone</h5>
        <MobilePairingCode email={email} onConnected={onConnected} surface="settings-pair-another" />
      </div>
    ) : null,
  };
}

/**
 * The page for one signed-in identity. `MobileAppPanel` keys it on the sync
 * account and user, so device lists, the paired banner, the watch baseline and
 * any QR code are discarded when either changes.
 */
function MobileAppPageContent({ workspacePath }: { workspacePath?: string | null }) {
  const auth = useAtomValue(stytchAuthAtom);
  const config = useAtomValue(syncConfigAtom);
  const [, updateConfig] = useAtom(setSyncConfigAtom);
  const email = useSignedInEmail();
  const signedIn = !!auth?.isAuthenticated;
  const syncEnabled = !!config.enabled;
  // One instance for the steps and the management sections, so doc-sync
  // status polling survives the switch between them.
  const sync = useMobileProjectSync(workspacePath);
  const { devices, failed, reload } = useDeviceListForMode(signedIn && syncEnabled);
  const [pairedDevice, setPairedDevice] = useState<PersonalSyncDevice | null>(null);
  const [bannerVisible, setBannerVisible] = useState(false);
  const [pairingAnother, setPairingAnother] = useState(false);
  // Devices sits last and starts collapsed; not persisted across visits.
  const [devicesOpen, setDevicesOpen] = useState(false);
  // Re-mounts the inventory after a pairing so the new phone shows without
  // waiting for its 30s poll.
  const [inventoryGeneration, setInventoryGeneration] = useState(0);
  const preventSleepMode = effectivePreventSleepMode(config);
  // The select and the banner button make the same change.
  const setPreventSleepMode = (mode: PreventSleepMode) => {
    updateConfig({ preventSleepMode: mode, preventSleepWhenSyncing: undefined });
    void window.electronAPI.invoke('sync:set-prevent-sleep', mode);
  };

  const blocks = resolveMobileAppPageBlocks({
    signedIn,
    devices,
    // Sync off means the list cannot be asked for, so no phone is known.
    devicesError: failed || !syncEnabled,
    syncEnabled,
    justPaired: !!pairedDevice,
  });

  const handlePaired = (device: PersonalSyncDevice) => {
    setPairedDevice(device);
    setBannerVisible(true);
    setPairingAnother(false);
    setInventoryGeneration((value) => value + 1);
    void reload();
  };

  const pairAnother = pairAnotherControls({
    email,
    open: pairingAnother,
    onToggle: () => {
      // Opening the pairing card expands Devices so the card is visible.
      if (!pairingAnother) setDevicesOpen(true);
      setPairingAnother((value) => !value);
    },
    onConnected: handlePaired,
  });

  return (
    <>
      <div className="provider-panel-header mb-5 border-b border-[var(--nim-border)] pb-4">
        <h3 className="provider-panel-title mb-1.5 text-xl font-semibold leading-tight text-[var(--nim-text)]">Mobile App</h3>
        <p className="provider-panel-description text-[13px] leading-relaxed text-[var(--nim-text-muted)]">
          Follow and reply to agent sessions on this computer from your phone.
        </p>
      </div>

      <ProfilesByAccount />

      {blocks.management && pairedDevice && bannerVisible && (
        <ConnectedBanner
          deviceName={pairedDevice.name}
          onKeepAwake={preventSleepMode === 'off' ? () => setPreventSleepMode('pluggedIn') : undefined}
          onDismiss={() => setBannerVisible(false)}
        />
      )}

      {blocks.steps === 'loading' && (
        <p className="mobile-app-loading m-0 mb-6 text-[13px] text-nim-muted" role="status">Loading devices…</p>
      )}
      {blocks.steps === 'show' && (
        <section className="mobile-app-setup-section mb-6">
          <MobilePairingSteps
            workspacePath={workspacePath}
            sync={sync}
            onPaired={handlePaired}
            phoneConnected={!!pairedDevice}
            surface="settings-setup"
          />
        </section>
      )}

      {blocks.management && (
        <section {...settingAnchor('mobile-app.projects')} className="mobile-app-projects-section mb-6">
          <div className="mb-2.5 flex items-center justify-between">
            <h4 className="m-0 text-[15px] font-semibold text-nim">Projects on your phone</h4>
            {sync.mode === 'selected' && (
              <span className="flex items-center gap-2.5">
                <span className="text-xs text-nim-muted">{mobileProjectSelectionSummary(sync)}</span>
                <MobileProjectSelectAll sync={sync} />
              </span>
            )}
          </div>
          <MobileProjectModeChoice sync={sync} currentWorkspacePath={workspacePath} />
        </section>
      )}

      <section className="mobile-app-settings-section mb-6 flex flex-col gap-4">
        {blocks.keepAwake && (
          <div>
            <SettingRow
              settingId="mobile-app.keep-awake"
              description="So prompts from your phone get through. The display can still turn off."
            >
              <select
                value={preventSleepMode}
                onChange={(e) => setPreventSleepMode(e.target.value as PreventSleepMode)}
                className={SELECT_CLASS}
                aria-label="Keep this computer awake"
              >
                <option value="off">Off</option>
                <option value="always">Always</option>
                <option value="pluggedIn">When plugged in</option>
              </select>
            </SettingRow>
            {preventSleepMode === 'off' && sync.syncOn && (
              <div className="mobile-app-sleep-warning mt-2 flex items-center gap-2 rounded-lg border border-[color-mix(in_srgb,var(--nim-warning)_25%,transparent)] bg-[color-mix(in_srgb,var(--nim-warning)_10%,transparent)] p-2 text-[11px] text-[var(--nim-warning)]">
                <MaterialSymbol icon="warning" size={14} className="shrink-0" />
                <span>Your computer may sleep and disconnect from sync. Enable sleep prevention to keep the connection alive.</span>
              </div>
            )}
          </div>
        )}
        {blocks.pushDelay && (
          <SettingRow
            settingId="mobile-app.push-delay"
            description="How long this computer is idle before notifications go to your phone."
          >
            <select
              value={config.idleTimeoutMinutes ?? 5}
              onChange={(e) => updateConfig({ idleTimeoutMinutes: Number(e.target.value) })}
              className={SELECT_CLASS}
              aria-label="Push notification delay"
            >
              <option value={1}>1 min</option>
              <option value={2}>2 min</option>
              <option value={5}>5 min</option>
              <option value={10}>10 min</option>
              <option value={15}>15 min</option>
              <option value={30}>30 min</option>
            </select>
          </SettingRow>
        )}
      </section>

      {blocks.management && (
        <p className="mobile-app-encryption-note m-0 flex items-center gap-2 text-xs text-nim-muted">
          <MaterialSymbol icon="lock" size={14} className="shrink-0 text-nim-success" />
          Sessions are end-to-end encrypted. Only your paired devices hold the key. Notification previews are sent through Apple unencrypted.
        </p>
      )}

      {blocks.devices && (
        <section {...settingAnchor('mobile-app.devices')} className="mobile-app-devices-section mt-6 mb-6">
          <DeviceInventoryPanel
            key={inventoryGeneration}
            enabled={syncEnabled}
            disclosure={{ open: devicesOpen, onOpenChange: setDevicesOpen }}
            // With the steps up, pairing happens in step 2.
            headerAction={blocks.management ? pairAnother.button : undefined}
            beforeList={blocks.management ? pairAnother.card : undefined}
          />
        </section>
      )}
    </>
  );
}

/** Remount key for state that belongs to one sync account and signed-in user. */
export function useMobileIdentityKey(): string {
  const config = useAtomValue(syncConfigAtom);
  const auth = useAtomValue(stytchAuthAtom);
  return `${config.personalOrgId ?? ''}:${auth?.user?.user_id ?? ''}`;
}

/**
 * Settings > Mobile App (Application scope). Setup steps while signed out or until a
 * phone is known to be paired; devices, keep-awake and notification delay stay
 * reachable under the conditions they had before the redesign.
 */
export function MobileAppPanel({ workspacePath }: { workspacePath?: string | null }) {
  const identityKey = useMobileIdentityKey();
  return (
    <div className="mobile-app-panel provider-panel flex flex-col" data-component="MobileAppPanel" data-testid="mobile-app-panel">
      <MobileAppPageContent key={identityKey} workspacePath={workspacePath} />
    </div>
  );
}
