import { useEffect, useRef, useState } from 'react';

import type {
  PersonalSyncDevice,
  PersonalSyncDevicesResult,
} from '../../../main/services/PersonalSyncDevicesService';
import {
  findNewlyPairedDevice,
  pairingPollDelayMs,
  takePairingBaseline,
  type PairingBaseline,
} from './mobilePairingState';

async function fetchDevices(): Promise<PersonalSyncDevice[] | null> {
  try {
    const result = (await window.electronAPI.invoke('sync:get-devices')) as PersonalSyncDevicesResult;
    return result?.success ? result.devices : null;
  } catch {
    // A failed poll is retried on the next tick; nothing to surface while waiting.
    return null;
  }
}

function isHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

/**
 * While `active`, watches the device list for the phone being paired.
 *
 * The baseline is fetched BEFORE the code is shown: `baselineAttempted` turns
 * true after the first fetch (successful or not), and the caller only shows
 * the code from then on. If that fetch failed, later polls keep trying for a
 * baseline; nothing counts as connected until one exists, so a phone that
 * was already paired is never mistaken for the new one.
 *
 * Each poll is an authenticated HTTP request: every 3s for the first two
 * minutes, then every 15s, and none while the window is hidden (resumed on
 * visibility). Stops after a match, when `active` turns false, and on unmount.
 *
 * Uses `invoke` polling rather than an IPC event subscription: components do
 * not subscribe to IPC events (docs/IPC_LISTENERS.md), and there is no device
 * event to subscribe to.
 */
export function usePairedDeviceWatch(
  active: boolean,
  onConnected: (device: PersonalSyncDevice) => void,
): { baselineAttempted: boolean } {
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;
  const [baselineAttempted, setBaselineAttempted] = useState(false);

  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let baseline: PairingBaseline | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    const startedAt = Date.now();

    const schedule = () => {
      if (stopped || isHidden()) return;
      timer = setTimeout(() => void tick(), pairingPollDelayMs(Date.now() - startedAt));
    };

    const tick = async () => {
      timer = undefined;
      if (inFlight) return;
      inFlight = true;
      const devices = await fetchDevices();
      inFlight = false;
      if (stopped) return;
      if (devices) {
        if (!baseline) {
          baseline = takePairingBaseline(devices);
        } else {
          const added = findNewlyPairedDevice(baseline, devices);
          if (added) {
            stopped = true;
            onConnectedRef.current(added);
            return;
          }
        }
      }
      setBaselineAttempted(true);
      schedule();
    };

    const onVisibility = () => {
      if (stopped || isHidden() || timer || inFlight) return;
      void tick();
    };
    document.addEventListener('visibilitychange', onVisibility);

    // The baseline fetch runs even while hidden: the code waits on it.
    void tick();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active]);

  return { baselineAttempted };
}
