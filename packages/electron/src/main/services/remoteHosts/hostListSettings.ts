/**
 * The host list in its own settings file, `userData/remote-hosts.json`, the
 * way the sandbox keeps its deployment record. The store is built on first
 * use, so a launch with no remote host never creates the file.
 */

import { rmSync } from 'node:fs';
import Store from '../../utils/privateSettingsStore';
import { validRecords, type HostListStore, type RemoteHostRecord } from './hostList';

export const HOST_LIST_SETTINGS_NAME = 'remote-hosts';

export function createSettingsHostList(): HostListStore {
  let store: Store<{ hosts: RemoteHostRecord[] }> | null = null;
  const open = () => (store ??= new Store<{ hosts: RemoteHostRecord[] }>({ name: HOST_LIST_SETTINGS_NAME }));
  const read = () => validRecords(open().get('hosts'));
  return {
    list: () => read(),
    put(record) {
      const records = read();
      const index = records.findIndex((existing) => existing.routeId === record.routeId);
      open().set('hosts', index >= 0 ? records.map((existing, i) => (i === index ? record : existing)) : [...records, record]);
    },
    remove(routeId) {
      open().set('hosts', read().filter((existing) => existing.routeId !== routeId));
    },
    removeFile() {
      const current = open();
      if (validRecords(current.get('hosts')).length > 0) return;
      const file = current.path;
      store = null;
      rmSync(file, { force: true });
    },
  };
}
