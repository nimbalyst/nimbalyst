import React, { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { useAtomValue } from 'jotai';
import { copyToClipboard } from '@nimbalyst/runtime/utils/clipboard';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';

import { track } from '../../analytics/track';
import { syncConfigAtom } from '../../store/atoms/appSettings';
import type { PersonalSyncDevice } from '../../../main/services/PersonalSyncDevicesService';
import { usePairedDeviceWatch } from './usePairedDeviceWatch';
import { pairingEventKey } from './mobilePairingState';

export const MOBILE_APP_STORE_URL = 'https://apps.apple.com/app/id6756393105';

/** A QR code must be dark-on-light to scan, whatever the theme. */
const QR_COLORS = { dark: '#000000', light: '#ffffff' };

/** The small code that opens the App Store listing on a phone without the app. */
function useAppStoreQr(): string | null {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    // margin 4: the bitmap carries a full white quiet zone of its own, so the
    // wrapper needs no fixed background color on any theme.
    QRCode.toDataURL(MOBILE_APP_STORE_URL, { width: 120, margin: 4, color: QR_COLORS, errorCorrectionLevel: 'L' })
      .then((url: string) => {
        if (!cancelled) setDataUrl(url);
      })
      .catch((err: unknown) => console.warn('[MobilePairingCode] App Store code failed:', err));
    return () => {
      cancelled = true;
    };
  }, []);
  return dataUrl;
}

/** Shown under the code: the large code carries the encryption key seed. */
export function MobilePairingKeyNote() {
  return (
    <p className="mobile-pairing-key-note m-0 flex items-center gap-2 text-xs text-nim-muted">
      <MaterialSymbol icon="lock" size={14} className="shrink-0 text-nim-success" />
      The large code carries your encryption key. Only scan it with your own phone.
    </p>
  );
}

const PRODUCTION_SYNC_URL = 'wss://sync.nimbalyst.com';
const DEVELOPMENT_SYNC_URL = 'ws://localhost:8790';

/**
 * Only dev builds honor `config.environment`; production always pairs against
 * production sync, and dev builds default to it too.
 */
export function useEffectiveSyncServerUrl(): string {
  const config = useAtomValue(syncConfigAtom);
  const environment = import.meta.env.DEV ? config.environment : undefined;
  return environment === 'development' ? DEVELOPMENT_SYNC_URL : PRODUCTION_SYNC_URL;
}

function isLocalDevServer(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0';
  } catch {
    return false;
  }
}

function replaceLocalhostWithIP(url: string, ip: string): string {
  try {
    const parsed = new URL(url);
    parsed.hostname = ip;
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return url;
  }
}

/**
 * The QR code, inline, with the three things to do on the phone (install,
 * scan, sign in) and a live "waiting" row. The code carries only the server URL and the encryption key
 * seed; the phone authenticates on its own. The device list is read before
 * the code appears (the baseline), then polled while it is up, and
 * `onConnected` fires with the phone that pairs.
 *
 * Callers key this on the signed-in identity so a different account never
 * sees a code or baseline generated for the previous one.
 */
export type MobilePairingSurface = 'settings-setup' | 'settings-pair-another' | 'dialog';

export function MobilePairingCode({
  email,
  onConnected,
  surface,
  showKeyNote = true,
}: {
  email: string | null;
  onConnected: (device: PersonalSyncDevice) => void;
  /** Where the code is shown, reported on `sync_qr_pairing_opened` and `sync_phone_paired`. */
  surface: MobilePairingSurface;
  /** The settings setup places the key note under its card instead. */
  showKeyNote?: boolean;
}) {
  const serverUrl = useEffectiveSyncServerUrl();
  const [qrDataUrl, setQRDataUrl] = useState<string | null>(null);
  const [qrPayload, setQRPayload] = useState<object | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const [connected, setConnected] = useState(false);

  // Local dev server: the phone needs the LAN IP, not localhost.
  const isLocalServer = isLocalDevServer(serverUrl);
  const [localIP, setLocalIP] = useState<string | null>(null);
  const [useLocalIP, setUseLocalIP] = useState(true);
  const effectiveUrl = isLocalServer && localIP && useLocalIP
    ? replaceLocalhostWithIP(serverUrl, localIP)
    : serverUrl;

  useEffect(() => {
    if (!isLocalServer) return;
    let cancelled = false;
    void window.electronAPI.network.getLocalIP().then((ip: string | null) => {
      if (!cancelled) setLocalIP(ip);
    });
    return () => {
      cancelled = true;
    };
  }, [isLocalServer]);

  const generateQR = useCallback(async () => {
    try {
      const payload = await window.electronAPI.credentials.generateQRPayload(effectiveUrl);
      // Wrap the payload in a nimbalyst:// deep link so the phone's camera
      // opens the app directly. It goes screen -> camera -> app and never
      // touches a server.
      const deepLinkUrl = `nimbalyst://pair?data=${encodeURIComponent(btoa(JSON.stringify(payload)))}`;
      // A QR code must be dark-on-light to scan, whatever the theme.
      const dataUrl = await QRCode.toDataURL(deepLinkUrl, {
        width: 280,
        margin: 1,
        color: { dark: '#000000', light: '#ffffff' },
        errorCorrectionLevel: 'M',
      });
      setQRPayload(payload);
      setQRDataUrl(dataUrl);
      setError(null);
      setCopied(false);
    } catch (err) {
      console.error('[MobilePairingCode] Failed to generate QR:', err);
      setError(err instanceof Error ? err.message : 'Failed to generate QR code');
    }
  }, [effectiveUrl]);

  useEffect(() => {
    void generateQR();
  }, [generateQR]);

  const appStoreQr = useAppStoreQr();

  // Desktop-side "the phone connected", so QR shown to paired is measurable
  // on one install id. Once per pairing: the ref covers this mount, and main
  // (`sync:claim-phone-paired`, one claim set for every window) covers other
  // windows and surfaces watching the same connection. If the claim cannot
  // be made, no event is sent.
  const syncConfig = useAtomValue(syncConfigAtom);
  const account = syncConfig.personalUserId ?? syncConfig.personalOrgId ?? '';
  const pairedTrackedRef = useRef(false);
  const { baselineAttempted } = usePairedDeviceWatch(!connected, (device) => {
    setConnected(true);
    if (!pairedTrackedRef.current) {
      pairedTrackedRef.current = true;
      const key = pairingEventKey(account, device);
      void (async () => {
        try {
          const claim = await window.electronAPI.invoke('sync:claim-phone-paired', { key }) as { first?: boolean } | undefined;
          if (claim?.first === true) track('sync_phone_paired', { surface });
        } catch (error) {
          console.warn('[MobilePairingCode] Could not claim the paired event:', error);
        }
      })();
    }
    onConnected(device);
  });
  // The code only appears once the baseline fetch has run (or failed once).
  const shownQrDataUrl = baselineAttempted ? qrDataUrl : null;

  // The existing "pairing opened" event, once per mount, when the code is
  // first on screen. "New code" does not count again.
  const trackedRef = useRef(false);
  useEffect(() => {
    if (shownQrDataUrl && !trackedRef.current) {
      trackedRef.current = true;
      track('sync_qr_pairing_opened', { surface });
    }
  }, [shownQrDataUrl, surface]);

  const handleCopyPayload = async () => {
    // Same rule as the code itself: nothing leaves before the baseline exists.
    if (!qrPayload || !baselineAttempted) return;
    try {
      await copyToClipboard(JSON.stringify(qrPayload, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error('[MobilePairingCode] Failed to copy:', err);
    }
  };

  return (
    <div className="mobile-pairing-code" data-testid="mobile-pairing-code">
      {isLocalServer && localIP && (
        <div className="mobile-pairing-dev-notice mb-3 rounded-lg border border-[var(--nim-warning)] bg-[color-mix(in_srgb,var(--nim-warning)_8%,transparent)] p-3">
          <p className="m-0 mb-1.5 text-xs font-medium text-[var(--nim-warning)]">Local Development Server</p>
          <label className="flex cursor-pointer items-center gap-2 text-xs text-nim">
            <input type="checkbox" checked={useLocalIP} onChange={(e) => setUseLocalIP(e.target.checked)} />
            Use LAN IP: <code className="rounded bg-nim-secondary px-1 py-0.5">{localIP}</code>
          </label>
          <p className="m-0 mt-1.5 select-text text-xs text-nim-faint">
            Server URL in QR: <code className="rounded bg-nim-secondary px-1 py-0.5">{effectiveUrl}</code>
          </p>
        </div>
      )}

      {error ? (
        <div className="mobile-pairing-error py-4">
          <p className="m-0 mb-3 select-text text-[13px] text-nim-error">{error}</p>
          <button
            type="button"
            className="rounded-md bg-nim-primary px-3 py-1.5 text-[13px] font-medium text-nim-on-primary hover:bg-nim-primary-hover"
            onClick={() => void generateQR()}
          >
            Try again
          </button>
        </div>
      ) : (
        <div className="mobile-pairing-code-body flex flex-wrap items-start gap-5">
          <div className="mobile-pairing-qr flex h-[176px] w-[176px] shrink-0 items-center justify-center rounded-lg bg-white p-2">
            {shownQrDataUrl ? (
              <img
                src={shownQrDataUrl}
                alt="QR code for pairing your phone"
                className="h-full w-full cursor-pointer"
                onClick={(e) => {
                  if (e.metaKey) void handleCopyPayload();
                }}
                title="Cmd+click to copy payload"
                data-testid="mobile-pairing-qr-image"
              />
            ) : (
              <span className="h-6 w-6 animate-spin rounded-full border-2 border-[var(--nim-border)] border-t-[var(--nim-primary)]" aria-label="Generating QR code" />
            )}
          </div>
          <div className="mobile-pairing-instructions min-w-[220px] flex-1">
            <ol className="m-0 mb-3.5 list-none p-0">
              <li className="mb-1.5 flex gap-2.5 text-[13px] text-nim">
                <span className="w-3 shrink-0 text-nim-faint">1</span>
                <span>Install Nimbalyst on your iPhone.</span>
              </li>
              <li className="mobile-pairing-app-store mb-2 flex items-center gap-2.5 pl-[22px]">
                <span className="flex h-[52px] w-[52px] shrink-0 items-center justify-center overflow-hidden rounded border border-nim">
                  {appStoreQr && <img src={appStoreQr} alt="QR code for the App Store listing" className="h-full w-full" />}
                </span>
                <span className="min-w-0 text-xs">
                  <button
                    type="button"
                    className="border-none bg-transparent p-0 text-nim-link hover:underline"
                    onClick={() => window.electronAPI.openExternal(MOBILE_APP_STORE_URL)}
                  >
                    Get the app on the App Store
                  </button>
                  <span className="block text-nim-faint">or scan this small code with the Camera app</span>
                </span>
              </li>
              <li className="mb-2 flex gap-2.5 text-[13px] text-nim">
                <span className="w-3 shrink-0 text-nim-faint">2</span>
                <span>Open it, tap Scan QR Code, and scan the large code.</span>
              </li>
              <li className="mb-2 flex gap-2.5 text-[13px] text-nim">
                <span className="w-3 shrink-0 text-nim-faint">3</span>
                <span className="select-text">
                  Sign in on the phone as {email ? <strong className="font-medium">{email}</strong> : 'the same account'}.
                </span>
              </li>
            </ol>
            <div
              className="mobile-pairing-waiting flex items-center gap-2.5 rounded-md border border-nim bg-nim px-3 py-2 text-xs text-nim-muted"
              role="status"
              data-testid="mobile-pairing-waiting"
            >
              <span className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-[var(--nim-border)] border-t-[var(--nim-primary)]" aria-hidden="true" />
              Waiting for your phone. This page updates when it connects.
            </div>
            <div className="mobile-pairing-links mt-3 flex flex-wrap items-center gap-3.5 text-xs">
              <button
                type="button"
                className="border-none bg-transparent p-0 text-nim-link hover:underline"
                onClick={() => setShowManual((value) => !value)}
                aria-expanded={showManual}
                data-testid="mobile-pairing-cant-scan"
              >
                Can&rsquo;t scan?
              </button>
              <button
                type="button"
                className="border-none bg-transparent p-0 text-nim-link hover:underline"
                onClick={() => void generateQR()}
                data-testid="mobile-pairing-new-code"
              >
                New code
              </button>
            </div>
            {showManual && (
              <div className="mobile-pairing-manual mt-3">
                <button
                  type="button"
                  className="qr-dev-copy-button flex items-center gap-1.5 rounded-md border border-nim bg-nim-tertiary px-3 py-1.5 text-xs font-medium text-nim-muted hover:bg-nim-hover disabled:opacity-50"
                  onClick={() => void handleCopyPayload()}
                  disabled={!qrPayload || !baselineAttempted}
                >
                  <MaterialSymbol icon={copied ? 'check' : 'content_copy'} size={14} />
                  {copied ? 'Copied' : 'Copy Pairing Data'}
                </button>
                <p className="m-0 mt-1.5 text-[11px] text-nim-faint">
                  Paste this into the mobile app&rsquo;s Manual Setup.
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {showKeyNote && (
        <div className="mt-3.5">
          <MobilePairingKeyNote />
        </div>
      )}
    </div>
  );
}
