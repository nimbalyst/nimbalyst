/**
 * Which providers this host runs, and whether each is signed in.
 *
 * A check runs the provider's own local status read (Codex: its account
 * read); nothing here reads, copies or returns a credential, an account name
 * or an address. Results are reused for `ttlMs`, and concurrent callers share
 * one check in flight, so a client polling `listProviders` or a burst of
 * creates cannot start one child process each.
 */

import type { HostProviderStatus } from '@nimbalyst/collab-protocol';

export type ProviderCheck = () => Promise<Omit<HostProviderStatus, 'provider' | 'checkedAt'>>;

export interface ProviderStatusChecker {
  /** The providers a session can be created with, in the order given. */
  readonly names: string[];
  /** Every provider's status. */
  statusAll(): Promise<HostProviderStatus[]>;
  /** One provider's status, or null for a provider this host does not run. */
  statusOf(provider: string): Promise<HostProviderStatus | null>;
  /** End any check still running. Called by host shutdown. */
  close?(): Promise<void>;
}

export const PROVIDER_STATUS_TTL_MS = 30_000;

export function createProviderStatusChecker(options: {
  checks: Record<string, ProviderCheck>;
  ttlMs?: number;
  now?: () => number;
  /** Ends the checks' own children (the Codex check's app-server). */
  close?: () => Promise<void>;
}): ProviderStatusChecker {
  const ttlMs = options.ttlMs ?? PROVIDER_STATUS_TTL_MS;
  const now = options.now ?? Date.now;
  const names = Object.keys(options.checks);
  const cached = new Map<string, HostProviderStatus>();
  const inFlight = new Map<string, Promise<HostProviderStatus>>();

  function statusOf(provider: string): Promise<HostProviderStatus | null> {
    const check = options.checks[provider];
    if (!check) return Promise.resolve(null);
    const hit = cached.get(provider);
    if (hit && now() - hit.checkedAt < ttlMs) return Promise.resolve(hit);
    const running = inFlight.get(provider);
    if (running) return running;
    const started = now();
    const work = (async (): Promise<HostProviderStatus> => {
      try {
        const result = await check();
        return { provider, ...result, checkedAt: started };
      } catch {
        // A fixed text: an error's message can carry an address or a token fragment.
        return { provider, installed: true, signIn: 'unknown', detail: 'The sign-in check failed.', checkedAt: started };
      }
    })().then((status) => {
      cached.set(provider, status);
      return status;
    }).finally(() => {
      inFlight.delete(provider);
    });
    inFlight.set(provider, work);
    return work;
  }

  return {
    names,
    statusOf,
    close: async () => { await options.close?.(); },
    async statusAll() {
      return Promise.all(names.map(async (name) => (await statusOf(name))!));
    },
  };
}
