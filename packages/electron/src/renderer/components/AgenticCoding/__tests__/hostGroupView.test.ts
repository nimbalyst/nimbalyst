// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { hostCreateMessage, hostGroupView, hostProviderChoices, type HostRouteView, type HostSessionListState } from '../hostGroupView';
import { wordProblems } from '../../UnifiedAI/__tests__/cardWords';

/**
 * A remote host's group in the session list, in each state it can be in. The
 * rule under test: the group says "no sessions" only when the host itself just
 * said so; a cached or failed list never reads as empty.
 */

const ready: HostRouteView = { routeId: 'rh_1', label: 'lab', status: { state: 'ready' } };
const unreachable: HostRouteView = { routeId: 'rh_1', label: 'lab', status: { state: 'unreachable', since: Date.UTC(2026, 11, 20, 12), lastFailure: { code: 'exit', message: 'ssh exited with 255.' } } };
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
    expect(hostGroupView(ready, loaded([], true, 'timed out'), '', titleOf).note).toEqual({ text: 'Cannot tell which sessions lab has: timed out.', tone: 'problem' });

    // From the cache with sessions: shown, and marked as possibly out of date.
    const cached = hostGroupView(unreachable, loaded(['host:h:a', 'host:h:b'], true, 'not reached'), '', titleOf);
    expect(cached).toMatchObject({ keys: ['host:h:a', 'host:h:b'], stale: true, note: { text: 'Saved on this computer; may be out of date.' } });

    // A fresh list whose host then went away: kept, marked, and "none" says when.
    expect(hostGroupView(unreachable, loaded(['host:h:a'], false), '', titleOf)).toMatchObject({ stale: true, note: { text: 'May be out of date until the host is reached again.' } });
    expect(hostGroupView(unreachable, loaded([], false), '', titleOf).note).toEqual({ text: 'lab had no sessions when last reached.', tone: 'muted' });

    // The list call threw.
    expect(hostGroupView(ready, { phase: 'failed', error: 'That remote host was removed.' }, '', titleOf).note).toEqual({ text: 'Cannot list the sessions on lab: That remote host was removed.', tone: 'problem' });

    // Not ready, in plain words, and no New session control.
    const replaced = hostGroupView({ ...ready, status: { state: 'replacedHost', previousHostId: 'h1', hostId: 'h2' } }, loaded(['host:h:a'], false), '', titleOf);
    expect(replaced).toMatchObject({ canCreate: false, connection: { tone: 'problem', text: expect.stringContaining('different Nimbalyst host') } });
    expect(hostGroupView({ ...ready, status: { state: 'connecting', attempt: 1 } }, loaded([], true), '', titleOf).connection).toEqual({ text: 'Connecting to lab…', tone: 'pending' });
    expect(hostGroupView({ ...ready, status: { state: 'incompatible', action: 'updateHost', message: 'Update Nimbalyst on lab.' } }, loaded([], true), '', titleOf).connection!.text).toBe('Update Nimbalyst on lab.');
    // Not started yet: nothing to report while the first list is out (asking starts the connection).
    expect(hostGroupView({ ...ready, status: { state: 'stopped' } }, { phase: 'loading' }, '', titleOf).connection).toBeNull();
    expect(hostGroupView({ ...ready, status: { state: 'stopped' } }, loaded([], true), '', titleOf).connection).toEqual({ text: 'Not connected to lab.', tone: 'problem' });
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
      { provider: 'openai-codex', label: 'Codex', available: false, detail: 'Run `codex login` on lab.' },
      { provider: 'other', label: 'other', available: false, detail: 'Not installed on lab.' },
      { provider: 'signed', label: 'signed', available: true },
    ]);
  });

  it('says what became of a new-session request that did not create one', () => {
    expect(hostCreateMessage({ ok: true, sessionKey: 'host:h:s' }, 'lab')).toEqual({ created: 'host:h:s', message: null });
    expect(hostCreateMessage({ ok: false, state: 'notSaved', message: 'lab has not been reached yet.' }, 'lab').message).toBe('The session was not created: lab has not been reached yet.');
    expect(hostCreateMessage({ ok: false, state: 'queued', message: 'x' }, 'lab').message).toBe('Saved on this computer; it may not have reached lab yet.');
    expect(hostCreateMessage({ ok: false, state: 'unverified', message: 'disk' }, 'lab').message).toBe('This computer could not confirm the request was saved (disk).');
    // G35: no outcome names a control or tells the person to act (the group's Refresh is its own label).
    for (const state of ['notSaved', 'queued', 'unverified', 'refused', undefined]) {
      expect(wordProblems({ text: hostCreateMessage({ ok: false, state, message: 'x' }, 'lab').message ?? '' }, true), String(state)).toEqual([]);
    }
    expect(hostCreateMessage({ ok: false, state: 'refused', message: 'Unknown provider.' }, 'lab')).toEqual({ created: null, message: 'Unknown provider.' });
  });
});
