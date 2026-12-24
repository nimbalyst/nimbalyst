// @vitest-environment node
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HOST_LIST_NEWER, HOST_LIST_PROBLEMS, HOST_LIST_UNCONFIRMED, HOST_LIST_UNREAD } from '../../../../shared/remoteHostSentences';
import { laterPromises } from '../../../../renderer/components/UnifiedAI/__tests__/cardWords';
import { asHostRecord, foldersOf, hostOfRecord, HostListUnverifiedWriteError, sshOf, relayOf, withRelay, type RemoteHostRecord } from '../hostList';
import { createHostListFile, hostListFileExists } from '../hostListFile';
import { checkTakenIn, planHostList, type HostListFile } from '../hostListMigration';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const ID = 'rh_00000000-0000-4000-8000-000000000001';
const old = (over: Partial<RemoteHostRecord> = {}): RemoteHostRecord => ({
  routeId: ID, label: 'lab', sshAlias: 'devbox', remoteFolder: '/srv/app', remoteCommand: ['/opt/nimbalyst-node'], remoteStateDir: '~/state',
  projectId: 'prj_1', installed: { version: '0.1.0', at: 5 }, createdAt: 7, ...over,
});

describe('what a launch does with the host lists it finds', () => {
  it('one old record becomes one host with one folder and the same key', () => {
    const plan = planHostList({ current: { kind: 'absent' }, backup: { kind: 'absent' }, previous: { kind: 'records', records: [old()], namedIds: [ID] } });
    expect(plan).toEqual({
      do: 'takeIn', records: [old()], file: {
        format: 2, takenIn: [ID], hosts: [{
          hostKey: ID, label: 'lab', createdAt: 7,
          transports: { ssh: { alias: 'devbox', command: ['/opt/nimbalyst-node'], stateDir: '~/state', installed: { version: '0.1.0', at: 5 } } },
          folders: [{ folderId: ID, path: '/srv/app', projectId: 'prj_1', addedAt: 7 }],
        }],
      },
    });
  });

  const absent = { kind: 'absent' } as const;
  const listed = (over: Partial<HostListFile> = {}) => ({ kind: 'list' as const, file: { format: 2 as const, takenIn: [ID], hosts: [hostOfRecord(old())], ...over } });
  const records = (...all: RemoteHostRecord[]) => ({ kind: 'records' as const, records: all, namedIds: all.map((r) => r.routeId) });

  it('two launches give the same: the second uses the list, a removed host stays removed, and only a record not seen before is taken in', () => {
    const list = listed();
    expect(planHostList({ current: list, backup: list, previous: records(old()) })).toEqual({ do: 'use', file: list.file, from: 'current' });
    const emptied = listed({ hosts: [] });
    expect(planHostList({ current: emptied, backup: absent, previous: records(old()) })).toMatchObject({ do: 'use', file: { hosts: [] } });
    // Added by an earlier version after going back to it. Same machine and folder as the first: still its own host.
    const added = old({ routeId: ID.replace(/1$/, '2') });
    expect(planHostList({ current: list, backup: absent, previous: records(old(), added) })).toMatchObject({ do: 'takeIn', records: [added], file: { takenIn: [ID, added.routeId], hosts: [{ hostKey: ID }, { hostKey: added.routeId }] } });
  });

  it('a damaged list gives way to its copy, never to the old list; a newer one is refused', () => {
    const damaged = { kind: 'invalid' } as const;
    expect(planHostList({ current: damaged, backup: listed(), previous: records(old()) })).toMatchObject({ do: 'use', from: 'backup' });
    // The old file still names hosts removed since; using it would send their kept prompts.
    expect(planHostList({ current: damaged, backup: absent, previous: records(old()) })).toEqual({ do: 'none', unreadable: true });
    expect(planHostList({ current: absent, backup: absent, previous: { kind: 'unreadable' } })).toEqual({ do: 'none', unreadable: true });
    expect(planHostList({ current: { kind: 'newer', format: 3 }, backup: listed(), previous: records(old()) })).toEqual({ do: 'refuse', format: 3 });
  });

  it('checks what was written by the old records and by the directories that hold saved requests; one a removal left is no failure', () => {
    const plan = planHostList({ current: absent, backup: absent, previous: records(old()) });
    if (plan.do !== 'takeIn') throw new Error('expected to take the record in');
    const check = (file: HostListFile, storeIds: string[] = [], named = [ID]) => checkTakenIn({ kind: 'list', file }, plan, { ...records(old()), namedIds: named }, storeIds);
    expect(check(plan.file, [ID, 'rh_removed'])).toBeNull();
    expect(check({ ...plan.file, hosts: [] })).toMatch(/missing/);
    expect(check({ ...plan.file, hosts: [hostOfRecord(old({ remoteFolder: '/elsewhere' }))] })).toMatch(/differs/);
    expect(check(plan.file, ['rh_unread'], [ID, 'rh_unread'])).toMatch(/saved requests/);
  });
});

describe('the list on disk', () => {
  const OLD = 'remote-hosts.json';
  const NEW = 'remote-hosts-v2.json';
  /** An app data folder as an earlier version left it: its list, and each host's store. */
  function folder(...hosts: RemoteHostRecord[]): string {
    const dir = fs.mkdtempSync(join(tmpdir(), 'nimbalyst-host-list-'));
    dirs.push(dir);
    if (hosts.length > 0) fs.writeFileSync(join(dir, OLD), JSON.stringify({ hosts }, null, '\t'));
    for (const { routeId } of hosts) {
      fs.mkdirSync(join(dir, 'remote-hosts', routeId, 'unbound'), { recursive: true });
      fs.writeFileSync(join(dir, 'remote-hosts', routeId, 'unbound', 'client.json'), '{}');
    }
    return dir;
  }
  function launch(dir: string, overrides: Partial<typeof fs> = {}, problemChanged?: (problem: unknown) => void) {
    const reports: Array<[string, Record<string, unknown>]> = [];
    const list = createHostListFile({ dir, fs: overrides, problemChanged, report: (event, data) => { reports.push([event, { ...data, newFileThere: fs.existsSync(join(dir, NEW)) }]); } });
    return { list, reports, events: () => reports.map(([event]) => event) };
  }
  const written = (dir: string) => JSON.parse(fs.readFileSync(join(dir, NEW), 'utf8')) as HostListFile;
  /** Everything in the folder but the new list's own files, by path and content. */
  const others = (dir: string) => (fs.readdirSync(dir, { recursive: true }) as string[]).filter((name) => !name.startsWith('remote-hosts-v2')).sort()
    .map((name) => [name, fs.statSync(join(dir, name)).isFile() ? fs.readFileSync(join(dir, name), 'utf8') : null]);

  it('takes the old list in once, says so before writing, and never touches the old file or a store', () => {
    const dir = folder(old());
    const before = others(dir);
    const first = launch(dir);
    expect(first.list.list()).toEqual([hostOfRecord(old())]);
    expect(first.events()).toEqual(['migration-starting', 'migration-ended', 'opened']);
    expect(first.reports[0][1]).toMatchObject({ records: 1, stores: 1, storesWithoutHost: 0, newFileThere: false });
    const bytes = fs.readFileSync(join(dir, NEW), 'utf8');
    const second = launch(dir);
    expect(second.list.list()).toEqual(first.list.list());
    expect(second.events()).toEqual(['opened']);
    expect(second.reports[0][1]).toMatchObject({ plan: 'current', previousFile: 'records', problem: 'none' });
    expect(fs.readFileSync(join(dir, NEW), 'utf8')).toBe(bytes);
    // The last host removed: the empty list stays while the old file would bring the host back.
    second.list.remove(ID);
    second.list.removeFile!();
    expect(launch(dir).list.list()).toEqual([]);
    expect(others(dir)).toEqual(before);
  });

  it.each(['openSync', 'fsyncSync', 'renameSync'] as const)('a write interrupted at %s is tried again, and one that never works leaves this launch on the old hosts in memory', (call) => {
    const dir = folder(old());
    const before = others(dir);
    let failures = 0;
    const failing = (times: number) => ({ [call]: (...args: unknown[]) => { if (failures++ < times) throw Object.assign(new Error('no'), { code: 'EIO' }); return (fs[call] as (...a: unknown[]) => unknown)(...args); } });
    const never = launch(dir, failing(Infinity));
    expect(never.list.list()).toEqual([hostOfRecord(old())]);
    expect(never.list.problem!()).toBe('notSaved');
    // A change is not lost quietly either: it throws, and the list is as it was.
    expect(() => never.list.remove(ID)).toThrow();
    expect(never.list.list()).toHaveLength(1);
    failures = 0;
    const once = launch(dir, failing(1));
    expect(once.list.problem!()).toBeNull();
    expect(once.events()).toContain('write-retried');
    expect(written(dir).hosts).toEqual([hostOfRecord(old())]);
    expect(others(dir)).toEqual(before);
  });

  it('a new list that fails a check is set aside, the launch runs from the old records, and a change then saves them', () => {
    const lost = { ...old({ routeId: ID.replace(/1$/, '3') }), sshAlias: 7 as never };
    const dir = folder(old(), lost);
    const heard: unknown[] = [];
    const { list, reports } = launch(dir, {}, (problem) => heard.push(problem));
    expect(list.list()).toEqual([hostOfRecord(old())]);
    expect(list.problem!()).toBe('notSaved');
    expect(reports.map(([event]) => event)).toEqual(['migration-starting', 'set-aside', 'migration-ended', 'opened']);
    const names = fs.readdirSync(dir).filter((name) => name.startsWith('remote-hosts-v2'));
    expect(names).toEqual([expect.stringMatching(/^remote-hosts-v2\.json\.set-aside-\d{4}-/)]);
    list.put(hostOfRecord(old({ label: 'renamed' })));
    // Saved now; the host that could not be read is still not in it.
    expect(list.problem!()).toBe('notTakenIn');
    expect(heard).toEqual(['notTakenIn']);
    expect(launch(dir).list.list()).toMatchObject([{ hostKey: ID, label: 'renamed' }]);
  });

  it('a list a newer version wrote is neither used nor changed, whatever is asked', () => {
    const dir = folder(old());
    fs.writeFileSync(join(dir, NEW), JSON.stringify({ format: 3, machines: ['x'] }));
    const all = () => (fs.readdirSync(dir) as string[]).sort().join() + fs.readFileSync(join(dir, NEW), 'utf8');
    const before = all();
    const { list } = launch(dir);
    expect(list.list()).toEqual([]);
    expect(list.problem!()).toBe('newer');
    expect(() => list.put(hostOfRecord(old()))).toThrow(HOST_LIST_NEWER);
    list.removeFile!();
    expect(all()).toBe(before);
  });

  it('a damaged list is read from its copy, stays where it is until something is saved, and is then kept under a dated name', () => {
    const dir = folder(old());
    launch(dir).list.list();
    fs.writeFileSync(join(dir, NEW), '{"format": 2, "hos');
    const { list } = launch(dir);
    expect(list.list()).toHaveLength(1);
    expect(list.problem!()).toBe('copyUsed');
    expect(fs.readFileSync(join(dir, NEW), 'utf8')).toBe('{"format": 2, "hos');
    list.put(hostOfRecord(old({ label: 'after' })));
    expect(list.problem!()).toBeNull();
    const aside = fs.readdirSync(dir).filter((name) => name.includes('set-aside'));
    expect(aside.map((name) => fs.readFileSync(join(dir, name), 'utf8'))).toEqual(['{"format": 2, "hos']);
    expect(written(dir).hosts).toMatchObject([{ label: 'after' }]);
  });

  it('with the list and its copy both damaged, a host added then is the only one, at every launch after; the damaged files are kept', () => {
    const dir = folder(old());
    launch(dir).list.remove(ID);
    for (const name of [NEW, 'remote-hosts-v2.backup.json']) fs.writeFileSync(join(dir, name), '{');
    const { list } = launch(dir);
    expect([list.list(), list.problem!()]).toEqual([[], 'unreadable']);
    list.put(hostOfRecord(old({ routeId: ID.replace(/1$/, '5'), label: 'again' })));
    // The old list still names the host removed before the damage.
    for (const _ of [1, 2]) expect(launch(dir).list.list().map((h) => h.label)).toEqual(['again']);
    expect(fs.readdirSync(dir).filter((name) => name.includes('set-aside'))).toHaveLength(2);
  });

  it('keeps every member it does not know through a change, and a host with no ssh or that it cannot show at all', () => {
    const dir = folder();
    const relay = { url: 'wss://x', later: { deep: [1] } };
    const known = { ...hostOfRecord(old()), colour: 'red', transports: { ssh: { alias: 'devbox', jump: 'j' }, relay, pigeon: { ring: 1 } }, folders: [{ folderId: ID, path: '/srv/app', addedAt: 1, pinned: true }, { folderId: 9 }] };
    const linked = { hostKey: 'rh_linked', label: 'studio', transports: { relay }, folders: [], createdAt: 1 };
    const strange = { hostKey: 'rh_later', kind: 'cluster' };
    fs.writeFileSync(join(dir, NEW), JSON.stringify({ format: 2, takenIn: [], hosts: [known, linked, strange], devices: { a: 1 } }));
    const { list } = launch(dir);
    expect(list.list().map((host) => [host.hostKey, sshOf(host)?.alias ?? null, foldersOf(host).length])).toEqual([[ID, 'devbox', 1], ['rh_linked', null, 0]]);
    const host = list.list()[0];
    list.put({ ...host, label: 'renamed' });
    list.put(hostOfRecord(old({ routeId: ID.replace(/1$/, '4') })));
    list.remove(ID.replace(/1$/, '4'));
    expect(written(dir)).toEqual({ format: 2, saves: 3, takenIn: [ID.replace(/1$/, '4')], hosts: [{ ...known, label: 'renamed' }, linked, strange], devices: { a: 1 } });
    // Not the last host's removal while something it cannot show is listed.
    list.remove(ID);
    list.remove('rh_linked');
    list.removeFile!();
    expect(written(dir).hosts).toEqual([strange]);
    expect(asHostRecord({ ...linked, hostKey: '../elsewhere' })).toBeNull();
  });

  it('a way through sync is one member beside ssh: without it the host is as an earlier build wrote it, and what it does not know in it stays', () => {
    const host = hostOfRecord(old());
    const link = { url: 'https://sync.example.test', roomPath: '/sync/org:o:user:u:relay', hostId: 'h', hostName: 'devbox', noisePublicKey: 'n', keyId: 'k', linkedBy: 'ssh' as const, linkedAt: 1 };
    const linked = withRelay(host, { wanted: true, link });
    expect(relayOf(linked)).toEqual({ wanted: true, link });
    expect(withRelay(linked, null)).toEqual(host);
    const { relay, ...others } = linked.transports as Record<string, unknown>;
    expect({ ...linked, transports: others }).toEqual(host);
    const later = { ...linked, transports: { ...others, relay: { ...(relay as object), phone: 7 } } } as unknown as typeof linked;
    expect(withRelay(later, { wanted: false, removed: { at: 2, by: 'Laptop' } }).transports.relay).toEqual({ phone: 7, wanted: false, removed: { at: 2, by: 'Laptop' } });
    expect(relayOf({ ...later, transports: { relay: { wanted: false, removed: { at: 2, by: '', byFingerprint: 'AAAA-BBBB' } } } } as unknown as typeof linked)).toEqual({ wanted: false, removed: { at: 2, by: '', byFingerprint: 'AAAA-BBBB' } });
    // One this version cannot use is no link, and not an error.
    expect(relayOf({ ...later, transports: { relay: { wanted: true, link: { url: 1 } } } } as unknown as typeof linked)).toEqual({ wanted: true });
    expect(relayOf({ ...later, transports: { relay: 'x' } } as unknown as typeof linked)).toBeNull();
  });

  it('a list with a way through sync, as written to disk, keeps every member of it through a read, a folder added and a folder removed', () => {
    // As text, and not made with this version's functions: what is on people's disks does not change with them.
    const relay = {
      wanted: false, phone: 7, later: { deep: [1, null] },
      link: { url: 'https://sync.example.test', roomPath: '/sync/org:o:user:u:relay', hostId: 'h', hostName: 'devbox', noisePublicKey: 'n', keyId: 'k', linkedBy: 'code', linkedAt: 3, pinned: true },
      removed: { at: 9, by: 'Laptop', byFingerprint: 'AAAA-BBBB', reason: 'lost' },
    };
    const pinned = { format: 2, saves: 4, takenIn: [], hosts: [{ hostKey: ID, label: 'devbox', createdAt: 1, transports: { ssh: { alias: 'devbox' }, relay }, folders: [{ folderId: ID, path: '/srv/app', projectId: 'prj_1', addedAt: 1 }] }] };
    const dir = folder();
    fs.writeFileSync(join(dir, NEW), JSON.stringify(pinned));
    const onDisk = () => { const [host] = written(dir).hosts as unknown as Array<{ transports: { relay: unknown }; folders: unknown[] }>; return { relay: host.transports.relay, folders: host.folders.length }; };

    const read = launch(dir).list.list()[0];
    expect(read.transports.relay).toEqual(relay);
    expect(relayOf(read)).toMatchObject({ wanted: false, link: { keyId: 'k', linkedBy: 'code' }, removed: { at: 9, by: 'Laptop', byFingerprint: 'AAAA-BBBB' } });
    const added = { ...read, folders: [...read.folders, { folderId: 'fd_2', path: '/srv/docs', addedAt: 2 }] };
    launch(dir).list.put(added);
    expect(onDisk()).toEqual({ relay, folders: 2 });
    const again = launch(dir).list.list()[0];
    launch(dir).list.put({ ...again, folders: again.folders.filter((one) => one.folderId !== 'fd_2') });
    expect(onDisk()).toEqual({ relay, folders: 1 });
    // Turned on again: what this version knows is replaced, and what it does not know stays.
    expect(withRelay(read, { wanted: true, link: relayOf(read)!.link }).transports.relay).toMatchObject({ wanted: true, phone: 7, later: { deep: [1, null] }, link: { pinned: true } });
  });

  it('back to the earlier version and up again, twice: what that version added is taken in, and a host removed here stays removed', () => {
    const host = (n: number) => old({ routeId: ID.replace(/1$/, String(n)), label: `h${n}` });
    const dir = folder(old(), host(2));
    const names = () => launch(dir).list.list().map((h) => h.label);
    const inOldBuild = (...hosts: RemoteHostRecord[]) => fs.writeFileSync(join(dir, OLD), JSON.stringify({ hosts }));
    const first = launch(dir).list;
    first.remove(host(2).routeId);
    first.removeFile!();
    expect(names()).toEqual(['lab']);
    // The earlier version still shows both; a host is added there. The removed one's store is still on disk.
    inOldBuild(old(), host(2), host(3));
    expect(names()).toEqual(['lab', 'h3']);
    expect(names()).toEqual(['lab', 'h3']);
    launch(dir).list.remove(host(3).routeId);
    inOldBuild(old(), host(2), host(3), host(4));
    expect(names()).toEqual(['lab', 'h4']);
    expect(launch(dir).list.problem!()).toBeNull();
    expect(names()).toEqual(['lab', 'h4']);
  });

  const COPY = 'remote-hosts-v2.backup.json';
  const again = (n: number, over: Partial<RemoteHostRecord> = {}) => old({ routeId: ID.replace(/1$/, String(n)), label: `h${n}`, createdAt: Date.now() + 60_000, ...over });
  const eio = () => Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
  /** A list whose host was removed, while the old file still names it, then damaged with its copy. */
  function removedThenDamaged(): string {
    const dir = folder(old());
    launch(dir).list.remove(ID);
    for (const name of [NEW, COPY]) fs.writeFileSync(join(dir, name), '{');
    return dir;
  }

  it('R1: a damaged list and copy stay in place until a new list is: a save that fails or dies at any call brings no removed host back', () => {
    let calls = 0;
    const count = Object.fromEntries((['openSync', 'writeFileSync', 'renameSync'] as const).map((call) => [call, (...args: unknown[]) => { calls++; return (fs[call] as (...a: unknown[]) => unknown)(...args); }]));
    launch(removedThenDamaged(), count).list.put(hostOfRecord(again(5)));
    expect(calls).toBeGreaterThan(4);
    for (let at = 1; at <= calls; at++) {
      const dir = removedThenDamaged();
      let n = 0;
      // Everything after the call fails too, as when the app died there.
      const dying = Object.fromEntries((['openSync', 'writeFileSync', 'renameSync'] as const).map((call) => [call, (...args: unknown[]) => { if (++n >= at) throw eio(); return (fs[call] as (...a: unknown[]) => unknown)(...args); }]));
      try { launch(dir, dying).list.put(hostOfRecord(again(5))); } catch { /* as it may */ }
      expect(launch(dir).list.list().map((h) => h.hostKey), `died at call ${at}`).not.toContain(ID);
    }
  });

  it('R1: a copy that missed a removal does not bring the host back when the list is then damaged', () => {
    const dir = folder(old());
    launch(dir).list.list();
    const failing = { openSync: ((target: string, ...rest: unknown[]) => { if (String(target).includes('backup')) throw eio(); return (fs.openSync as (...a: unknown[]) => unknown)(target, ...rest); }) as typeof fs.openSync };
    launch(dir, failing).list.remove(ID);
    fs.writeFileSync(join(dir, NEW), '{');
    const { list } = launch(dir);
    expect([list.list(), list.problem!()]).toEqual([[], 'unreadable']);
  });

  it('R1: a copy that can neither be written nor moved is said to be behind, the next launch brings it up to date, and one used in the list\'s place is never used silently', () => {
    const dir = folder(old());
    launch(dir).list.list();
    const stale = fs.readFileSync(join(dir, COPY));
    const failing = {
      openSync: ((target: string, ...rest: unknown[]) => { if (String(target).includes('backup')) throw eio(); return (fs.openSync as (...a: unknown[]) => unknown)(target, ...rest); }) as typeof fs.openSync,
      renameSync: ((from: string, to: string) => { if (String(from).includes('backup')) throw eio(); fs.renameSync(from, to); }) as typeof fs.renameSync,
    };
    const { list } = launch(dir, failing);
    list.remove(ID);
    expect(list.problem!()).toBe('copyNotSaved');
    expect(fs.readFileSync(join(dir, COPY))).toEqual(stale);
    expect(launch(dir).list.problem!()).toBeNull();
    expect(fs.readFileSync(join(dir, COPY), 'utf8')).toBe(fs.readFileSync(join(dir, NEW), 'utf8'));
    // Damaged where the number of its last save still shows, equal to the copy's: the copy is the same list. Otherwise it is said.
    const text = fs.readFileSync(join(dir, NEW), 'utf8');
    fs.writeFileSync(join(dir, NEW), text.slice(0, -3));
    expect(launch(dir).list.problem!()).toBeNull();
    fs.writeFileSync(join(dir, NEW), text.replace(/"saves": \d+/, '"saves": 99').slice(0, -3));
    expect(launch(dir).list.problem!()).toBe('copyUsed');
  });

  it('R1: an old list that could not be read when the new one was lost brings nothing back once repaired, but what an earlier version adds later is taken in', () => {
    const dir = removedThenDamaged();
    const before = fs.readFileSync(join(dir, OLD), 'utf8');
    fs.writeFileSync(join(dir, OLD), '{');
    launch(dir).list.put(hostOfRecord(again(5)));
    fs.writeFileSync(join(dir, OLD), before);
    expect(launch(dir).list.list().map((h) => h.label)).toEqual(['h5']);
    fs.writeFileSync(join(dir, OLD), JSON.stringify({ hosts: [old(), again(6)] }));
    for (const _ of [1, 2]) expect(launch(dir).list.list().map((h) => h.label)).toEqual(['h5', 'h6']);
  });

  it('an old list that could not be read at the first launch, with nothing removed yet, is taken in once it can be', () => {
    const dir = folder(old());
    const before = fs.readFileSync(join(dir, OLD), 'utf8');
    fs.writeFileSync(join(dir, OLD), '{');
    launch(dir).list.put(hostOfRecord(again(5)));
    fs.writeFileSync(join(dir, OLD), before);
    expect(launch(dir).list.list().map((h) => h.label)).toEqual(['h5', 'lab']);
  });

  it('R3: a list that could not be read is not taken for damaged: a change is made to what it holds once it can be read, and to nothing until then', () => {
    const dir = folder(old());
    launch(dir).list.put({ ...hostOfRecord(old()), folders: [...hostOfRecord(old()).folders, { folderId: 'fd_2', path: '/srv/two', addedAt: 2 }] });
    const bytes = fs.readFileSync(join(dir, NEW));
    let unreadable = [NEW, COPY];
    const failing = { readFileSync: ((target: string, ...rest: unknown[]) => { if (unreadable.some((name) => String(target).endsWith(name))) throw eio(); return (fs.readFileSync as (...a: unknown[]) => unknown)(target, ...rest); }) as typeof fs.readFileSync };
    const { list } = launch(dir, failing);
    expect(list.list()).toEqual([]);
    expect(() => list.put(hostOfRecord(again(5)))).toThrow(/could not be read/);
    expect(fs.readFileSync(join(dir, NEW))).toEqual(bytes);
    unreadable = [];
    list.put(hostOfRecord(again(5)));
    expect(list.list().map((h) => h.label)).toEqual(['lab', 'h5']);
    expect(launch(dir).list.list().map((h) => [h.label, foldersOf(h).length])).toEqual([['lab', 2], ['h5', 1]]);
    expect(fs.readdirSync(dir).filter((name) => name.includes('set-aside'))).toEqual([]);

    // The change was made to the copy's record: only what it changed goes into the list's.
    fs.writeFileSync(join(dir, COPY), JSON.stringify({ format: 2, takenIn: [ID], hosts: [hostOfRecord(old())] }));
    unreadable = [NEW];
    const other = launch(dir, failing).list;
    const [held] = other.list();
    unreadable = [];
    other.put({ ...held, label: 'renamed' });
    expect(launch(dir).list.list().map((h) => [h.label, foldersOf(h).length])).toEqual([['renamed', 2], ['h5', 1]]);
  });

  it('S1: a change that was written but never read back says that, one that was not written says something else, and the next change goes by what is on disk', () => {
    const dir = folder(old());
    launch(dir).list.list();
    let failing: 'rename' | 'readback' | null = null;
    let renamed = false;
    const faults = {
      renameSync: ((from: string, to: string) => { if (failing === 'rename') throw eio(); fs.renameSync(from, to); if (String(to).endsWith(NEW)) renamed = true; }) as typeof fs.renameSync,
      readFileSync: ((target: string, ...rest: unknown[]) => { if (failing === 'readback' && renamed && String(target).endsWith(NEW)) throw eio(); return (fs.readFileSync as (...a: unknown[]) => unknown)(target, ...rest); }) as typeof fs.readFileSync,
    };
    const { list } = launch(dir, faults);
    const thrown = (change: () => void) => { try { change(); return null; } catch (error) { return error; } };
    failing = 'rename';
    expect(thrown(() => list.remove(ID))).not.toBeInstanceOf(HostListUnverifiedWriteError);
    expect(written(dir).hosts).toHaveLength(1);
    failing = 'readback';
    expect(thrown(() => list.remove(ID))).toMatchObject({ name: 'HostListUnverifiedWriteError', message: HOST_LIST_UNCONFIRMED });
    expect(written(dir).hosts).toEqual([]);
    failing = null;
    list.put(hostOfRecord(again(5)));
    expect(list.list().map((h) => h.label)).toEqual(['h5']);
    for (const _ of [1, 2]) expect(launch(dir).list.list().map((h) => h.label)).toEqual(['h5']);
  });

  it('R4: an old list naming a host with saved requests that cannot be read is no empty list, nor is one whose store folders cannot be listed', () => {
    const lost = { ...old(), sshAlias: 7 as never };
    const dir = folder(lost);
    const before = others(dir);
    expect(launch(dir).list.problem!()).toBe('notTakenIn');
    expect(others(dir)).toEqual(before);
    const blind = { readdirSync: ((target: string) => { if (String(target).includes('remote-hosts')) throw eio(); return fs.readdirSync(target); }) as unknown as typeof fs.readdirSync };
    const noStores = folder(lost);
    fs.rmSync(join(noStores, 'remote-hosts'), { recursive: true });
    // Nothing saved for it, as an earlier version left it out too. Not known whether something is: said.
    expect(launch(noStores).list.problem!()).toBeNull();
    expect(launch(noStores, blind).list.problem!()).toBe('notTakenIn');
    const good = launch(folder(old()), blind);
    expect([good.list.list().length, good.list.problem!()]).toEqual([1, 'notSaved']);
    expect(good.reports.find(([event]) => event === 'migration-ended')![1].reason).toMatch(/could not be listed/);
  });

  it('R7: an empty list that holds members this version does not know is kept', () => {
    const dir = folder();
    fs.writeFileSync(join(dir, NEW), JSON.stringify({ format: 2, takenIn: [], hosts: [hostOfRecord(old())], futureSetting: { value: 42 } }));
    const { list } = launch(dir);
    list.remove(ID);
    list.removeFile!();
    launch(dir).list.put(hostOfRecord(again(5)));
    expect(written(dir)).toMatchObject({ futureSetting: { value: 42 }, hosts: [{ label: 'h5' }] });
  });

  it('with no old file, the last removal leaves nothing for the next launch to find', () => {
    const dir = folder();
    const { list } = launch(dir);
    expect(list.list()).toEqual([]);
    expect(hostListFileExists(dir)).toBe(false);
    list.put(hostOfRecord(old()));
    list.remove(ID);
    list.removeFile!();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('what the page says of a list that is not simply the saved one promises nothing about later', () => {
    for (const text of [...Object.values(HOST_LIST_PROBLEMS), HOST_LIST_UNREAD, HOST_LIST_UNCONFIRMED]) expect(laterPromises(text, null)).toEqual([]);
  });
});
