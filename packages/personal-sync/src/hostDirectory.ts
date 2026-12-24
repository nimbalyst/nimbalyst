/** Which hosts are enrolled: kept in objects, or fixed in a worker's configuration. */
import {
  RELAY_DEVICE_ID_PATTERN,
  cleanDeviceName,
  type RelayEnrolledHost,
} from '@nimbalyst/collab-protocol';
import { publicKeyBytes, relayKeyId } from './bytes';
import { enrollmentClash, sameAccount, type RelayHostEnrollment, type RelayListEntry } from './hostEnrollment';
import type { RelayAccount } from './principals';

export interface RelayHostRecord extends RelayAccount {
  signingPublicKey: string;
  noisePublicKey: string;
  hostId: string;
  name: string;
  /** The device that enrolled it, as it named itself. Shown to a person; decides nothing. */
  enrolledByDevice: string;
  enrolledAt: number;
}

export interface RelayHostDirectory {
  read(keyId: string): Promise<RelayHostRecord | null>;
  list(account: RelayAccount): Promise<RelayEnrolledHost[]>;
  /** Absent where the hosts are fixed. */
  changes?: {
    enroll(keyId: string, record: RelayHostRecord): Promise<'enrolled' | 'conflict' | 'enrolledElsewhere' | 'tooManyHosts'>;
    /** Leaves alone a key that is enrolled in another account. */
    remove(account: RelayAccount, keyId: string): Promise<void>;
  };
}

/**
 * A record and its list entry are in different objects, so any other request
 * can run between two of the calls below. What is kept true through all of it:
 * once every request has finished, a host that has a record is on its account's
 * list. (The other way round is allowed; reading the list drops such an entry.)
 *
 * It holds because `enroll` stamps the entry again after writing the record,
 * and everything that drops an entry read its stamp before it looked at, or
 * deleted, the record.
 */
export function storedHostDirectory(namespace: DurableObjectNamespace<RelayHostEnrollment>): RelayHostDirectory {
  const keyObject = (keyId: string) => namespace.get(namespace.idFromName(`key:${keyId}`));
  const accountObject = ({ orgId, userId }: RelayAccount) => namespace.get(namespace.idFromName(`account:${orgId}:${userId}`));

  const list = async (account: RelayAccount): Promise<RelayEnrolledHost[]> => {
    const listed = accountObject(account);
    const entries: RelayListEntry[] = await listed.listKeys();
    const hosts = await Promise.all(entries.map(async entry => {
      const record = await keyObject(entry.keyId).readHost();
      if (record && sameAccount(record, account)) return [shown(entry.keyId, record)];
      await listed.dropKey(entry);
      return [];
    }));
    return hosts.flat().sort((a, b) => a.enrolledAt - b.enrolledAt);
  };

  return {
    read: async keyId => keyObject(keyId).readHost(),
    list,
    changes: {
      async enroll(keyId, record) {
        const key = keyObject(keyId);
        const listed = accountObject(record);
        const clash = enrollmentClash(await key.readHost(), record);
        if (clash) return clash;
        if (!(await listed.addKey(keyId))) {
          // Entries without a record count toward the limit until a read drops them.
          await list(record);
          if (!(await listed.addKey(keyId))) return 'tooManyHosts';
        }
        const written = await key.writeHost(record);
        if (written !== 'written') return written;
        await listed.addKey(keyId, true);
        return 'enrolled';
      },
      async remove(account, keyId) {
        const listed = accountObject(account);
        const entry = (await listed.listKeys()).find((candidate: RelayListEntry) => candidate.keyId === keyId);
        await keyObject(keyId).deleteHost(account);
        if (entry) await listed.dropKey(entry);
      },
    },
  };
}

/** One entry of the configuration that lists hosts instead of enrolling them. */
export interface RelayFixedHost {
  hostId: string;
  name: string;
  signingPublicKey: string;
  noisePublicKey: string;
}

/** Throws on a list it cannot use in full: a host silently left out would be harder to understand than a service that will not start. */
export async function fixedHostDirectory(hosts: readonly RelayFixedHost[], account: RelayAccount): Promise<RelayHostDirectory> {
  const records = new Map<string, RelayHostRecord>();
  for (const host of hosts) {
    const signingKey = publicKeyBytes(host?.signingPublicKey);
    if (!signingKey || !publicKeyBytes(host.noisePublicKey) || typeof host.hostId !== 'string'
      || !RELAY_DEVICE_ID_PATTERN.test(host.hostId) || typeof host.name !== 'string') {
      throw new Error('A listed host is not valid');
    }
    records.set(await relayKeyId(signingKey), {
      orgId: account.orgId,
      userId: account.userId,
      hostId: host.hostId,
      name: cleanDeviceName(host.name),
      signingPublicKey: host.signingPublicKey,
      noisePublicKey: host.noisePublicKey,
      enrolledByDevice: '',
      enrolledAt: 0,
    });
  }
  return {
    read: async keyId => records.get(keyId) ?? null,
    list: async asked => [...records].flatMap(([keyId, record]) => (sameAccount(record, asked) ? [shown(keyId, record)] : [])),
  };
}

function shown(keyId: string, { hostId, name, noisePublicKey, enrolledAt, enrolledByDevice }: RelayHostRecord): RelayEnrolledHost {
  return { keyId, hostId, name, noisePublicKey, enrolledAt, enrolledByDevice };
}
