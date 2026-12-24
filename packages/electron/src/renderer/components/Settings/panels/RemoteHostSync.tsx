/**
 * The parts of the Remote hosts page about Nimbalyst sync: the ways to a host
 * with the switch, its devices with the one-time code, requests to join it,
 * asking to join one, and linking one with a code. What each says and offers is
 * `remoteHostSyncView`; the state is main's, and arrives in atoms.
 *
 * Main asks for a yes where one is needed (`why: 'confirm'`), and then the
 * same call is sent again with `confirmed`. Nothing here decides that by
 * itself, and nothing else asks.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { accountSyncAtom } from '../../../store/atoms/hostSessions';
import type { AccountHostView, HostCodeReading, HostDevicesView, HostSyncReply } from '../../../../shared/remoteHostSync';
import {
  codeCancelled, codeUsed, deviceNotRemoved, deviceRemoved, HOST_CONTROLS, JOIN_ANSWERS, joinAnswered, linked, LINK_COMMAND, NO_ACCESS_HERE, selfRemoved, syncProblemNotice, turnedOffUntold,
} from '../../../../shared/remoteHostSentences';
import type { HostRouteView } from '../../AgenticCoding/hostGroupView';
import { fullTime, hostDevicesSection, hostJoinSection, hostLinkSection, hostRequestBoxes, hostWayRows, type HostDeviceRow, type HostJoinButton, type HostJoinSection, type HostRequestBox, type HostSyncConfirm, type HostSyncIntent } from './remoteHostSyncView';
import { buttonClass, CopyButton, errorText, headingClass, hintClass, inputClass, linkClass, primaryButtonClass, textClass, TONE_CLASS, type AddNotice } from './RemoteHostParts';

async function send<T>(channel: string, ...args: unknown[]): Promise<HostSyncReply<T>> {
  try { return await window.electronAPI.invoke(channel, ...args) as HostSyncReply<T>; } catch (error) { return { ok: false, why: 'failed', quote: errorText(error) }; }
}

/** One call at a time from one part of the page; what did not happen is a notice. Null: it did not, or it needs a yes (`confirm`). */
function useCall(label: string, onNotice: AddNotice) {
  const [busy, setBusy] = useState(false);
  const call = useCallback(async <T,>(channel: string, args: unknown[], confirm?: () => void): Promise<T | null> => {
    setBusy(true);
    const reply = await send<T>(channel, ...args);
    setBusy(false);
    if (reply.ok) return reply;
    if (reply.why === 'confirm' && confirm) confirm();
    else onNotice(syncProblemNotice(reply.why, label, reply.quote), 'problem');
    return null;
  }, [label, onNotice]);
  return [busy, call] as const;
}

/** The time, each second while something on screen counts down. */
function useNow(counting: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!counting) return undefined;
    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, [counting]);
  return counting ? now : Date.now();
}

/** Runs once for each new value of something main says and goes on saying. */
function useOnce<T extends string | number>(value: T | null, run: (value: T) => void): void {
  const seen = useRef<T | null>(null);
  useEffect(() => {
    if (value === seen.current) return;
    seen.current = value;
    if (value !== null) run(value);
  });
}

export function HostSwitch({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: (on: boolean) => void }): React.ReactElement {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} className="remote-host-switch" onClick={() => onChange(!on)} />;
}

const Fingerprint = ({ value }: { value: string }) => <span className="remote-host-fingerprint select-text">{value}</span>;

/** The box a question or a code is in; the card's confirmations use the same. */
function Box({ label, children }: { label: string; children: React.ReactNode }): React.ReactElement {
  return <div className="remote-host-confirm" role="group" aria-label={label}>{children}</div>;
}

// ---------------------------------------------------------------------------
// On a host's card
// ---------------------------------------------------------------------------

export function RemoteHostSyncConfirm({ route, confirm, onIntent, onNotice }: { route: HostRouteView; confirm: HostSyncConfirm; onIntent: (intent: HostSyncIntent | null) => void; onNotice: AddNotice }): React.ReactElement {
  const act = useSyncActs(route, onIntent, onNotice);
  const { intent } = confirm;
  return (
    <Box label={confirm.label}>
      <p className={textClass}>{confirm.text}</p>
      <div className="flex flex-wrap items-center gap-2 mt-2">
        <button type="button" className={primaryButtonClass} disabled={act.busy} onClick={() => { void (intent.kind === 'turnOff' ? act.turn(false, true) : act.remove(intent, true, confirm.device)); }}>{confirm.label}</button>
        <button type="button" className={buttonClass} onClick={() => onIntent(null)}>{HOST_CONTROLS.cancel}</button>
      </div>
    </Box>
  );
}

/** Turning the switch and removing a device: asked for from their own controls, and again from the question. */
function useSyncActs(route: HostRouteView, onIntent: (intent: HostSyncIntent | null) => void, onNotice: AddNotice) {
  const { routeId, label } = route;
  const [busy, call] = useCall(label, onNotice);
  const turn = async (on: boolean, confirmed = false) => {
    const told = await call<{ hostTold?: boolean; serviceTold?: boolean }>('remote-hosts:set-sync', [routeId, { on, ...(confirmed ? { confirmed } : {}) }], () => onIntent({ kind: 'turnOff' }));
    if (!told) return;
    onIntent(null);
    const untold = turnedOffUntold(told, label);
    if (untold) onNotice(untold, 'problem');
  };
  const remove = async ({ key, addedAt }: { key: string; addedAt: number }, confirmed = false, device?: HostDeviceRow) => {
    const reply = await call<{ removed: boolean; device?: string; fingerprint?: string }>('remote-hosts:remove-device', [routeId, { key, addedAt, ...(confirmed ? { confirmed } : {}) }], () => onIntent({ kind: 'removeDevice', key, addedAt }));
    if (!reply) return;
    onIntent(null);
    const gone = { name: reply.device ?? device?.name ?? '', fingerprint: reply.fingerprint ?? device?.fingerprint };
    if (!reply.removed) onNotice(deviceNotRemoved(gone, label), 'problem');
    else onNotice(device?.thisComputer ? selfRemoved(label, route.sshAlias !== null) : deviceRemoved(gone, label), 'muted');
  };
  return { busy, turn, remove };
}

export function RemoteHostWays({ route, disabled, onIntent, onNotice }: { route: HostRouteView; disabled: boolean; onIntent: (intent: HostSyncIntent | null) => void; onNotice: AddNotice }): React.ReactElement | null {
  const act = useSyncActs(route, onIntent, onNotice);
  const rows = hostWayRows(route);
  if (rows.length === 0) return null;
  return (
    <div className="remote-host-ways mt-3" data-testid="remote-host-ways">
      <div className="remote-host-field-label">Ways to reach it</div>
      <ul aria-label={`Ways to reach ${route.label}`}>
        {rows.map(({ id, name, inUse, words, on }) => (
          <li key={id} className="remote-host-way flex items-start justify-between gap-3 mt-1.5" data-way={id}>
            <div className={`min-w-0 ${textClass}`}>
              <span>{name}</span>
              {inUse && <span className="remote-host-way-in-use">In use</span>}
              <div className={`select-text ${words.tone === 'problem' ? TONE_CLASS.problem : TONE_CLASS.muted}`}>{words.text}</div>
              {words.quote && <pre className="remote-host-detail select-text">{words.quote}</pre>}
              {words.more && <div className={`${hintClass} mt-1 select-text`}>{words.more}</div>}
            </div>
            {on !== undefined && <HostSwitch on={on} label={`Reach ${route.label} through Nimbalyst sync`} disabled={disabled || act.busy} onChange={(next) => { void act.turn(next); }} />}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function RemoteHostRequests({ route, devices, onNotice }: { route: HostRouteView; devices: HostDevicesView | null; onNotice: AddNotice }): React.ReactElement | null {
  const now = useNow((devices?.requests.length ?? 0) > 0);
  const [busy, call] = useCall(route.label, onNotice);
  const boxes = hostRequestBoxes(route, devices, now);
  const answer = async ({ requestId, name, fingerprint }: HostRequestBox, allow: boolean) => {
    const reply = await call<{ outcome: Parameters<typeof joinAnswered>[0] }>('remote-hosts:answer-join', [route.routeId, { requestId, allow }]);
    const late = reply && joinAnswered(reply.outcome, allow, { name, fingerprint }, route.label);
    if (late) onNotice(late, 'problem');
  };
  return boxes.length === 0 ? null : (
    <>
      {boxes.map((box) => (
        <Box key={box.requestId} label={box.title}>
          <p className={textClass} role="status">{box.title}</p>
          <p className={`${hintClass} mt-1`}>{box.kind} · <Fingerprint value={box.fingerprint} /></p>
          <div className="remote-host-compare select-text">{box.code}</div>
          <p className={`${hintClass} mt-1`}>{box.note}</p>
          <div className="flex flex-wrap items-center gap-2 mt-2">
            <button type="button" className={primaryButtonClass} disabled={busy} onClick={() => { void answer(box, true); }}>{JOIN_ANSWERS.allow}</button>
            <button type="button" className={buttonClass} disabled={busy} onClick={() => { void answer(box, false); }}>{JOIN_ANSWERS.deny}</button>
          </div>
        </Box>
      ))}
    </>
  );
}

function Disclosure({ title, children }: { title: string; children: React.ReactNode }): React.ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2.5">
      <button type="button" className={`remote-host-disclosure flex items-center gap-1 font-medium ${textClass}`} aria-expanded={open} onClick={() => setOpen((was) => !was)}>
        <span className="material-symbols-outlined text-[16px] text-[var(--nim-text-muted)]" aria-hidden="true">{open ? 'arrow_drop_down' : 'arrow_right'}</span>
        {title}
      </button>
      {open && children}
    </div>
  );
}

export function RemoteHostDevices({ route, devices, disabled, onIntent, onNotice }: { route: HostRouteView; devices: HostDevicesView | null; disabled: boolean; onIntent: (intent: HostSyncIntent | null) => void; onNotice: AddNotice }): React.ReactElement | null {
  const { routeId, label } = route;
  const act = useSyncActs(route, onIntent, onNotice);
  const [busy, call] = useCall(label, onNotice);
  const code = devices?.code ?? null;
  const now = useNow(code?.state === 'shown');
  // Said once, whether or not the list is open, and then main lets go of the code.
  const used = code?.state === 'used' ? { name: code.device, fingerprint: code.fingerprint } : null;
  useOnce(used?.fingerprint ?? null, () => {
    if (used) onNotice(codeUsed(used, label), 'muted');
    void send('remote-hosts:cancel-code', routeId);
  });
  const view = hostDevicesSection(route, devices, now);
  if (!view) return null;
  const off = disabled || busy || act.busy;
  const make = () => { void call('remote-hosts:create-code', [routeId]); };
  const cancel = async () => {
    const outcome = await call<Parameters<typeof codeCancelled>[0]>('remote-hosts:cancel-code', [routeId]);
    const said = outcome && codeCancelled(outcome, label, fullTime);
    if (said) onNotice(said, 'problem');
  };
  return (
    <div className="remote-host-devices" data-testid="remote-host-devices">
      <Disclosure title={view.title}>
        <p className={`${hintClass} mt-1`}>{view.note}</p>
        <ul aria-label={`Devices of ${label}`}>
          {view.rows.map((device) => (
            <li key={device.key} className="remote-host-device flex items-start justify-between gap-3 mt-1.5">
              <div className={`min-w-0 select-text ${textClass}`}>
                <span>{device.name}</span><span className="text-[var(--nim-text-muted)]">{device.about}</span>
                <div className="text-[var(--nim-text-muted)]">{device.added}</div>
                <Fingerprint value={device.fingerprint} />
              </div>
              <button type="button" className={`shrink-0 ${linkClass}`} disabled={off} aria-label={`${HOST_CONTROLS.remove} ${device.name}, ${device.fingerprint}`} onClick={() => { void act.remove(device, false, device); }}>{HOST_CONTROLS.remove}</button>
            </li>
          ))}
        </ul>
        {view.code?.state === 'shown' && (
          <Box label={view.code.title}>
            <p className={textClass}>{view.code.title}</p>
            <p className={`${hintClass} mt-1`}>{view.code.how}</p>
            <pre className="remote-host-detail select-text" data-testid="remote-host-code">{view.code.code}</pre>
            <p className={`${hintClass} mt-1`}>{view.code.note}</p>
            <div className="flex flex-wrap items-center gap-2 mt-2">
              <CopyButton text={view.code.code} what="the code" primary />
              <button type="button" className={buttonClass} disabled={off} onClick={() => { void cancel(); }}>{HOST_CONTROLS.cancel}</button>
            </div>
          </Box>
        )}
        {view.code?.state === 'expired' && (
          <Box label={view.code.text}>
            <p className={textClass}>{view.code.text}</p>
            <div className="flex flex-wrap items-center gap-2 mt-2">
              <button type="button" className={primaryButtonClass} disabled={off} onClick={make}>{HOST_CONTROLS.newCode}</button>
              <button type="button" className={buttonClass} disabled={off} onClick={() => { void cancel(); }}>{HOST_CONTROLS.cancel}</button>
            </div>
          </Box>
        )}
        {view.addDevice && <button type="button" className={`mt-2 ${linkClass}`} disabled={off} onClick={make}>{HOST_CONTROLS.addDevice}</button>}
        {view.changes && (
          <Disclosure title="Earlier changes">
            <ul aria-label={`Earlier changes to the devices of ${label}`}>
              {view.changes.map((change, i) => <li key={i} className={`${hintClass} mt-1 select-text`}>{change.text} <Fingerprint value={change.fingerprint} /></li>)}
            </ul>
          </Disclosure>
        )}
      </Disclosure>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Letting this computer in
// ---------------------------------------------------------------------------

/** Asking the host `keyId`: what to show, and what its buttons do. */
export function useHostJoin(keyId: string | null, label: string, onNotice: AddNotice): { view: HostJoinSection | null; busy: boolean; press: (id: HostJoinButton) => void } {
  const { join } = useAtomValue(accountSyncAtom);
  const now = useNow(join?.state === 'waiting' && join.keyId === keyId);
  const [busy, call] = useCall(label, onNotice);
  if (keyId === null) return { view: null, busy, press: () => {} };
  const press = (id: HostJoinButton) => {
    switch (id) {
      case 'ask': void call('remote-hosts:ask-to-join', [keyId]); return;
      case 'yes':
      case 'no': void call('remote-hosts:confirm-join', [id === 'yes']); return;
      case 'cancel': void send('remote-hosts:cancel-join');
    }
  };
  return { view: hostJoinSection(keyId, join, now), busy, press };
}

/** How the asking stands, under a host's name. Its buttons are here unless the card has its own row for them. */
export function RemoteHostJoin({ join: { view, busy, press }, buttons }: { join: ReturnType<typeof useHostJoin>; buttons: boolean }): React.ReactElement | null {
  if (!view) return null;
  const row = buttons && view.buttons.length > 0 && (
    <div className="flex flex-wrap items-center gap-2 mt-2">
      {view.buttons.map(({ id, label, primary }) => <button key={id} type="button" className={primary ? primaryButtonClass : buttonClass} disabled={busy} onClick={() => press(id)}>{label}</button>)}
    </div>
  );
  return (
    <>
      {view.line && <p className={`${hintClass} mt-2 select-text`} role="status">{view.line}</p>}
      {view.box ? (
        <Box label={view.box.title ?? view.line ?? ''}>
          {view.box.title && <p className={textClass}>{view.box.title}</p>}
          <div className="remote-host-compare select-text">{view.box.code}</div>
          <p className={`${hintClass} mt-1`}>{view.box.note}</p>
          {row}
        </Box>
      ) : row}
    </>
  );
}

/** A host on the account that this computer has no access to. */
export function AccountHostCard({ host, onNotice }: { host: AccountHostView; onNotice: AddNotice }): React.ReactElement {
  const join = useHostJoin(host.keyId, host.name, onNotice);
  const first = !join.view?.line;
  return (
    <li className="remote-host-card" data-testid="remote-host-account-card">
      <div className="remote-host-card-header">
        <div className="min-w-0">
          <div className="text-[13px] font-semibold text-[var(--nim-text)] truncate">{host.name}</div>
          <div className="text-[12px] text-[var(--nim-text-muted)]">{NO_ACCESS_HERE}</div>
        </div>
        {first && <button type="button" className={`shrink-0 ${buttonClass}`} disabled={join.busy} onClick={() => join.press('ask')}>{HOST_CONTROLS.askToJoin}</button>}
      </div>
      {!first && <RemoteHostJoin join={join} buttons />}
    </li>
  );
}

export function RemoteHostLinkForm({ onNotice }: { onNotice: AddNotice }): React.ReactElement {
  const { link } = useAtomValue(accountSyncAtom);
  const [text, setText] = useState('');
  /** What main read in a text; used only while that text is in the field. */
  const [read, setRead] = useState<{ text: string; reading: HostCodeReading } | null>(null);
  const [busy, call] = useCall('The host', onNotice);
  const reading = text.trim() && read?.text === text ? read.reading : null;
  useOnce(link?.state === 'linked' ? link.routeId : null, () => {
    if (link) onNotice(linked(link.name), 'muted');
    setText('');
    void send('remote-hosts:cancel-link');
  });
  const edit = (value: string) => {
    setText(value);
    // How the last one went is about the code that was in the field.
    if (link?.state === 'ended') void send('remote-hosts:cancel-link');
    if (!value.trim()) return;
    void window.electronAPI.invoke('remote-hosts:read-code', value.trim()).then((found: HostCodeReading) => setRead({ text: value, reading: found }), () => setRead({ text: value, reading: { ok: false, why: 'incomplete' } }));
  };
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (reading?.ok) void call('remote-hosts:link', [text.trim()]);
  };
  const view = hostLinkSection(link, reading);
  return (
    <form className="remote-host-link-form" onSubmit={submit} aria-label="Link a host with a code">
      <h4 className={headingClass}>Link a host with a code</h4>
      {view.field && (
        <>
          <p className={hintClass}>For a machine this computer does not reach over SSH. Run <code>{LINK_COMMAND}</code> in its terminal, or choose Add a device on a computer that already has access, and paste the code here.</p>
          <div className="flex items-center gap-2 mt-2.5">
            <input className={`${inputClass} remote-host-code-input`} aria-label="Code" value={text} onChange={(event) => edit(event.target.value)} placeholder="nimbalyst-host:1:" spellCheck={false} autoCapitalize="off" autoComplete="off" />
            <button type="submit" className={`shrink-0 ${primaryButtonClass}`} disabled={!text.trim() || busy}>{HOST_CONTROLS.linkHost}</button>
          </div>
        </>
      )}
      {view.problem && <p className="text-[12px] leading-relaxed text-[var(--nim-error)] mt-1 select-text" role="alert">{view.problem}</p>}
      {view.box && (
        <Box label={view.box.title}>
          <p className={textClass}>{view.box.title}</p>
          {view.box.fingerprint && <p className={`${hintClass} mt-1`}>Fingerprint <Fingerprint value={view.box.fingerprint} /></p>}
          {view.box.note && <p className={`${hintClass} mt-1`} role="status">{view.box.note}</p>}
          {view.box.thisComputer && <p className={`${textClass} mt-1`}>{view.box.thisComputer.name} · <Fingerprint value={view.box.thisComputer.fingerprint} /></p>}
          {view.cancel && <button type="button" className={`mt-2 ${buttonClass}`} onClick={() => { void send('remote-hosts:cancel-link'); }}>{HOST_CONTROLS.cancel}</button>}
        </Box>
      )}
    </form>
  );
}
