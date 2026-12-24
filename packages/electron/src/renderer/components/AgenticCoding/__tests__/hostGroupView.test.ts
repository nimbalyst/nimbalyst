// @vitest-environment node
import { HOST_LIST_UNREAD } from '../../../../shared/remoteHostSentences';
import { describe, expect, it } from 'vitest';
import { hostCreateMessage, hostGroupPlace, hostGroupView as groupView, hostPendingCreateLines as createLines, hostProviderChoices, type HostRouteFolder, type HostRouteView, type HostSessionListState } from '../hostGroupView';
import { laterPromises, wordProblems } from '../../UnifiedAI/__tests__/cardWords';

/**
 * A remote host's group in the session list, in each state it can be in. The
 * rule under test: the group says "no sessions" only when the host itself just
 * said so; a cached or failed list never reads as empty.
 */

const folder: HostRouteFolder = { folderId: 'rh_1', path: '/srv/app', projectId: 'p1', registering: false };
const folders = [folder];
const ready: HostRouteView = { routeId: 'rh_1', label: 'lab', folders, status: { state: 'ready' } };
const unreachable: HostRouteView = { routeId: 'rh_1', label: 'lab', folders, status: { state: 'unreachable', since: Date.UTC(2026, 11, 20, 12), lastFailure: { code: 'exit', message: 'ssh exited with 255.' } } };
/** The group of a host with one folder. */
const hostGroupView = (route: HostRouteView, list: HostSessionListState, query: string, titlesOf: (key: string) => string | undefined) => groupView(route, folder, list, query, titlesOf);
const hostPendingCreateLines = (route: HostRouteView, sending: readonly string[]) => createLines(route, sending, folder);
const titles: Record<string, string> = { 'host:h:a': 'Fix the parser', 'host:h:b': 'Write docs' };
const titleOf = (key: string) => titles[key];
const loaded = (keys: string[], cached: boolean, error?: string): HostSessionListState => ({ phase: 'loaded', keys, cached, ...(error ? { error } : {}) });

describe('a remote host group in the session list', () => {
  it('says what it knows in each state, and never reads as empty when the truth is that it cannot tell', () => {
    // A host that just answered with no sessions: the one case that says so.
    const none = hostGroupView(ready, loaded([], false), '', titleOf);
    expect(none).toMatchObject({ connection: null, note: { text: 'No sessions on lab yet.' }, keys: [], stale: false, canCreate: true, hidden: false });

    // Loading.
    expect(hostGroupView(ready, { phase: 'loading' }, '', titleOf)).toMatchObject({ note: { text: 'Loading sessions from lab…', tone: 'pending' }, keys: [] });

    // From the cache with nothing in it, the host not reached: cannot tell, with the reason on the connection line.
    const cannotTell = hostGroupView(unreachable, loaded([], true, 'lab has not been reached yet.'), '', titleOf);
    expect(cannotTell.note).toEqual({ text: 'Cannot tell which sessions lab has.', tone: 'problem' });
    expect(cannotTell.connection).toMatchObject({ tone: 'problem', text: expect.stringContaining('Could not reach lab since') });
    expect(cannotTell.connection!.text).toContain('ssh exited with 255.');
    expect(cannotTell).toMatchObject({ stale: true, canCreate: false });
    // The same from the cache while the host is ready (the request itself failed): the error is on the note.
    expect(hostGroupView(ready, loaded([], true, 'timed out'), '', titleOf).note).toEqual({ text: 'Cannot tell which sessions lab has. The reason given was: “timed out”', tone: 'problem' });

    // From the cache with sessions: shown, and marked as possibly out of date.
    const cached = hostGroupView(unreachable, loaded(['host:h:a', 'host:h:b'], true, 'not reached'), '', titleOf);
    expect(cached).toMatchObject({ keys: ['host:h:a', 'host:h:b'], stale: true, note: { text: 'Saved on this computer; may be out of date.' } });

    // A fresh list whose host then went away: kept, marked, and "none" says when.
    expect(hostGroupView(unreachable, loaded(['host:h:a'], false), '', titleOf)).toMatchObject({ stale: true, note: { text: 'May be out of date until the host is reached again.' } });
    expect(hostGroupView(unreachable, loaded([], false), '', titleOf).note).toEqual({ text: 'lab had no sessions when last reached.', tone: 'muted' });

    // The list call threw.
    expect(hostGroupView(ready, { phase: 'failed', error: 'That remote host was removed.' }, '', titleOf).note).toEqual({ text: 'The sessions on lab could not be listed. The reason given was: “That remote host was removed.”', tone: 'problem' });
    // Main's own sentence for it is said as it is.
    for (const list of [{ phase: 'failed' as const, error: HOST_LIST_UNREAD }, loaded([], true, HOST_LIST_UNREAD)]) expect(hostGroupView(ready, list, '', titleOf).note!.text.endsWith(` ${HOST_LIST_UNREAD}`)).toBe(true);
    // A cause that names a control is left out, wherever it would show.
    const names = 'Press Remove host, then Retry.';
    for (const list of [{ phase: 'failed' as const, error: names }, loaded([], true, names), loaded(['host:h:a'], true, names)]) expect(hostGroupView(ready, list, '', titleOf).note!.text).not.toMatch(/Press|Remove host|Retry/);
    // What an error or a saved file said reaches the line only as a quoted past cause, connecting or not.
    for (const code of ['storeUnreadable', 'connectFailed']) for (const status of [{ state: 'connecting' as const, attempt: 2 }, { state: 'unreachable' as const, since: 1 }]) {
      const text = (message: string) => hostGroupView({ ...ready, status: { ...status, lastFailure: { code, message } } }, loaded([], true), '', titleOf).connection!.text;
      expect(text('EACCES: permission denied')).toMatch(/could not be read|attempt failed/);
      expect(text('EACCES: permission denied')).toMatch(/The reason given was: “EACCES: permission denied”$/);
      expect(text(names)).not.toMatch(/Press|Remove host|Retry/);
    }

    // Not ready, in plain words, and no New session control.
    const replaced = hostGroupView({ ...ready, status: { state: 'replacedHost', previousHostId: 'h1', hostId: 'h2' } }, loaded(['host:h:a'], false), '', titleOf);
    expect(replaced).toMatchObject({ canCreate: false, connection: { tone: 'problem', text: expect.stringContaining('different Nimbalyst host') } });
    expect(hostGroupView({ ...ready, status: { state: 'connecting', attempt: 1 } }, loaded([], true), '', titleOf).connection).toEqual({ text: 'Connecting to lab…', tone: 'pending' });
    expect(hostGroupView({ ...ready, status: { state: 'incompatible', action: 'updateHost', message: 'Update Nimbalyst on lab.' } }, loaded([], true), '', titleOf).connection!.text).toBe('Update Nimbalyst on lab.');
    // Not started yet: nothing to report while the first list is out (asking starts the connection).
    expect(hostGroupView({ ...ready, status: { state: 'stopped' } }, { phase: 'loading' }, '', titleOf).connection).toBeNull();
    expect(hostGroupView({ ...ready, status: { state: 'stopped' } }, loaded([], true), '', titleOf).connection).toEqual({ text: 'Not connected to lab.', tone: 'problem' });
  });

  it('says what to do about a failure as well as what it was, as long as that is still true and the person\'s to do', () => {
    const line = (status: HostRouteView['status'], extra: Partial<HostRouteView> = {}) => hostGroupView({ ...ready, status, ...extra }, loaded([], true), '', titleOf).connection!.text;
    const keyUnknown = { code: 'hostKeyUnknown', message: 'ssh does not know the key of devbox.', action: 'Run "ssh devbox" in a terminal once, check the fingerprint and accept it.' };
    expect(line({ state: 'unreachable', since: 1, lastFailure: keyUnknown })).toContain(`${keyUnknown.message} ${keyUnknown.action}`);
    expect(line({ state: 'connecting', attempt: 2, lastFailure: keyUnknown })).toBe(`Reconnecting to lab: ${keyUnknown.message} ${keyUnknown.action}`);
    // The schedule ran out: nothing keeps trying.
    const down = { code: 'hostNotRunning', message: 'No host runs on lab.', action: 'Start it on lab with "nimbalyst-node host --config <file>". Nimbalyst keeps trying.' };
    expect(line({ state: 'connecting', attempt: 2, lastFailure: down })).toMatch(/Nimbalyst keeps trying\.$/);
    expect(line({ state: 'unreachable', since: 1, lastFailure: down })).toMatch(/"nimbalyst-node host --config <file>"\.$/);
    // A host Nimbalyst installed is started by Nimbalyst.
    expect(line({ state: 'connecting', attempt: 2, lastFailure: down }, { installed: { version: '0.1.0', at: 1 } })).not.toMatch(/Start it/);
    expect(line({ state: 'stopped', after: 'removalFailed' })).not.toMatch(/trying|by itself|connects/);
  });

  it('says of each new session not made yet where it stands, and offers Send again only where that does something', () => {
    const create = { id: 'c', folderId: 'rh_1', provider: 'claude-code', createdAt: 1, state: 'pending' as const, active: false };
    const lines = (over: Partial<typeof create> | { state: 'needsUser' | 'refused'; refusalCode?: string }, route: HostRouteView = ready, sending: string[] = []) => hostPendingCreateLines({ ...route, pendingCreates: [{ ...create, ...over }] }, sending)[0];
    expect(lines({})).toMatchObject({ title: 'New Claude Code session', sendAgain: { label: 'Send again', enabled: true } });
    expect(lines({ active: true }).sendAgain).toBeNull();
    expect(lines({}, unreachable).sendAgain).toBeNull();
    expect(lines({ state: 'needsUser' }).sendAgain).toEqual({ label: 'Send again', enabled: true });
    expect(lines({ state: 'needsUser' }, ready, ['c']).sendAgain).toEqual({ label: 'Sending again…', enabled: false });
    expect(lines({ state: 'refused', refusalCode: 'providerNotSignedIn' }).text).toMatch(/^Not created\./);
    // Not confirmed is never said as not made.
    for (const state of ['needsUser', 'pending'] as const) expect(lines({ state } as never).text).not.toMatch(/Not created|refused/);
    for (const route of [ready, unreachable]) for (const over of [{}, { active: true }, { state: 'needsUser' as const }, { state: 'refused' as const }]) expect(wordProblems({ text: lines(over, route).text }, true)).toEqual([]);
    expect(hostPendingCreateLines({ ...ready, pendingCreates: null }, [])).toEqual([]);
  });

  it('no line of a group promises anything the host\'s published state does not make true', () => {
    const failures = [undefined, { code: 'hostNotRunning', message: 'No host runs on lab.', action: 'Start it there. Nimbalyst keeps trying.' }, { code: 'connectionDropped', message: 'The connection to lab ended.', action: 'Nimbalyst reconnects and catches up by itself.' }, { code: 'storeUnreadable', message: 'EIO' }, { code: 'connectFailed', message: 'EACCES' }];
    const statuses: Array<HostRouteView['status']> = [
      { state: 'ready' }, { state: 'idle' }, { state: 'closed' }, { state: 'stopped' }, { state: 'stopped', after: 'removalFailed' }, { state: 'replacedHost', previousHostId: 'h1', hostId: 'h2' }, { state: 'storeUnavailable', message: 'x' },
      ...failures.flatMap((lastFailure) => [{ state: 'connecting' as const, attempt: 2, ...(lastFailure ? { lastFailure } : {}) }, { state: 'unreachable' as const, since: 1, ...(lastFailure ? { lastFailure } : {}) }]),
    ];
    const creates = (['pending', 'needsUser', 'notConfirmed', 'refused'] as const).flatMap((state) => [true, false].map((active) => ({ id: `${state}${active}`, folderId: 'rh_1', provider: 'claude-code', createdAt: 1, state, active })));
    let tries = 0;
    for (const status of statuses) {
      const route: HostRouteView = { ...ready, status, pendingCreates: creates };
      const lines = [{ phase: 'loading' as const }, { phase: 'failed' as const, error: 'x' }, loaded([], true, 'x'), loaded(['host:h:a'], true), loaded([], false), loaded(['host:h:a'], false)].flatMap((list) => { const view = hostGroupView(route, list, '', titleOf); return [view.connection?.text ?? '', view.note?.text ?? '']; });
      for (const text of [...lines, ...hostPendingCreateLines(route, []).map((l) => l.text)]) {
        expect(laterPromises(text, status.state), `${JSON.stringify(status)}: ${text}`).toEqual([]);
        if (/keeps trying|by itself/.test(text)) tries++;
      }
    }
    expect(tries).toBeGreaterThan(0);
  });

  it('groups of one host are told apart by their folder, a lone one goes by the host\'s name, and each lists its own new sessions', () => {
    const other: HostRouteFolder = { ...folder, folderId: 'fd_2', path: '/srv/docs/' };
    const both = { ...ready, folders: [folder, other] };
    const titles = (of: HostRouteView) => of.folders.map((f) => hostGroupPlace(of, f).title);
    expect(titles(ready)).toEqual([ready.label]);
    // Also when the paths end the same.
    for (const second of [other, { ...other, path: '/home/me/app' }]) expect(new Set(titles({ ...ready, folders: [folder, second] })).size).toBe(2);
    const create = (id: string, folderId: string | null) => ({ id, folderId, provider: 'claude-code', createdAt: 1, state: 'needsUser' as const, active: false });
    const waiting = { ...both, pendingCreates: [create('a', 'rh_1'), create('b', 'fd_2'), create('lost', null)] };
    // One for a folder no longer shown is still to be seen somewhere.
    expect([folder, other].map((f) => createLines(waiting, [], f).map((line) => line.id))).toEqual([['a', 'lost'], ['b']]);
    for (const list of [{ phase: 'loading' as const }, loaded([], true, 'x'), loaded([], false)]) for (const status of [ready.status, unreachable.status]) expect(laterPromises(groupView({ ...both, status }, other, list, '', titleOf).note!.text, status.state)).toEqual([]);
  });

  it('matches host sessions on title only, hiding the group only when the host’s own list has no match', () => {
    expect(hostGroupView(ready, loaded(['host:h:a', 'host:h:b'], false), 'PARSER', titleOf).keys).toEqual(['host:h:a']);
    expect(hostGroupView(ready, loaded(['host:h:a', 'host:h:b'], false), 'host:h', titleOf)).toMatchObject({ keys: [], hidden: true });
    // A cached list with no match cannot say the host has none.
    expect(hostGroupView(unreachable, loaded(['host:h:a'], true), 'docs', titleOf)).toMatchObject({ hidden: false, keys: [], note: { text: expect.stringContaining('may be out of date') } });
    // Cannot tell stays cannot tell under a search.
    expect(hostGroupView(unreachable, loaded([], true), 'docs', titleOf)).toMatchObject({ hidden: false, note: { tone: 'problem' } });
  });

  it('offers only providers the host reports installed and not signed out, with the host’s reason for the rest', () => {
    const choices = hostProviderChoices([
      { provider: 'claude-code', installed: true, signIn: 'unknown' },
      { provider: 'openai-codex', installed: true, signIn: 'notSignedIn', detail: 'Run `codex login` on lab.' },
      { provider: 'other', installed: false, signIn: 'unknown' },
      { provider: 'signed', installed: true, signIn: 'signedIn' },
    ], 'lab');
    expect(choices).toEqual([
      { provider: 'claude-code', label: 'Claude Code', available: true, detail: 'Sign-in is not checked until the first prompt.' },
      { provider: 'openai-codex', label: 'Codex', available: false, detail: 'Not signed in on lab. lab said: “Run `codex login` on lab.”' },
      { provider: 'other', label: 'other', available: false, detail: 'Not installed on lab.' },
      { provider: 'signed', label: 'signed', available: true },
    ]);
  });

  it('says what became of a new-session request that did not create one', () => {
    expect(hostCreateMessage({ ok: true, sessionKey: 'host:h:s' }, 'lab')).toEqual({ created: 'host:h:s', message: null });
    expect(hostCreateMessage({ ok: false, state: 'notSaved', message: 'lab has not been reached yet.' }, 'lab').message).toBe('The session was not created. The reason given was: “lab has not been reached yet.”');
    expect(hostCreateMessage({ ok: false, state: 'queued', message: 'x' }, 'lab').message).toMatch(/saved on this computer, but it was not sent then/);
    expect(hostCreateMessage({ ok: false, state: 'unverified', message: 'x', cause: 'disk' }, 'lab').message).toBe('This computer could not confirm the request was saved. The reason given was: “disk”');
    // G35: no outcome names a control or tells the person to act (the group's Refresh is its own label).
    for (const state of ['notSaved', 'queued', 'unverified', 'refused', 'needsUser', 'failed', 'closed', undefined] as const) {
      expect(wordProblems({ text: hostCreateMessage({ ok: false, state, message: 'x' }, 'lab').message ?? '' }, true), String(state)).toEqual([]);
    }
    expect(hostCreateMessage({ ok: false, state: 'refused', message: 'x', refusal: { code: 'providerUnsupported', message: 'x' } }, 'lab')).toEqual({ created: null, message: 'The session was not created. lab could not run that agent.' });
  });
});
