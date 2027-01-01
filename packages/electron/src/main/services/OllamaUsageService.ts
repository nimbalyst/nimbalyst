import { createHash } from 'node:crypto';
import { OLLAMA_POLL_MS, ollamaUsageSnapshot, type OllamaUsageSettings } from '../../shared/ollamaAccountUsage';
import type { ProviderUsageSnapshot } from '../../shared/providerUsage';
import { readOllamaAccount } from './OllamaAccountClient';

type AccountReading = Awaited<ReturnType<typeof readOllamaAccount>>;
interface Account {
  reading: AccountReading;
  observedAt: number;
  retryAt: number;
  failures: number;
  pending?: Promise<void>;
}
const unavailable = { balance: null, history: null };
const MAX_BACKOFF_MS = 15 * OLLAMA_POLL_MS;
const IDLE_MS = 60 * OLLAMA_POLL_MS;

/** Renderer windows drive polls. Main coalesces them and observes one cooldown per key. */
export function createOllamaUsageService(
  getSettings: (workspace: string) => OllamaUsageSettings | undefined,
  resolveKey: (endpointId: string) => string | undefined,
  read = readOllamaAccount,
) {
  const accounts = new Map<string, Account>();

  function binding(workspace: string) {
    const settings = getSettings(workspace);
    if (!settings?.enabled) return { enabled: false } as const;
    try {
      const key = settings.endpointId ? resolveKey(settings.endpointId) : undefined;
      return {
        enabled: true,
        endpointId: settings.endpointId,
        key,
        identity: key ? createHash('sha256').update(key).digest('hex') : undefined,
      } as const;
    } catch {
      // Vault access can fail while locked; the renderer only gets a fixed message.
      return { enabled: true } as const;
    }
  }

  async function refresh(account: Account, key: string): Promise<void> {
    const result = await read(key).catch(() => unavailable as AccountReading);
    const now = Date.now();
    account.reading = result;
    account.observedAt = now;
    account.failures = result.balance && result.history ? 0 : Math.min(account.failures + 1, 5);
    const backoff = Math.min(MAX_BACKOFF_MS, OLLAMA_POLL_MS * 2 ** Math.max(0, account.failures - 1));
    account.retryAt = now + Math.max(backoff, result.retryAfterMs ?? 0);
  }

  return {
    async get(workspace: string): Promise<ProviderUsageSnapshot | null> {
      const selected = binding(workspace);
      if (!selected.enabled) return null;
      if (!selected.key || !selected.identity) {
        return { ...ollamaUsageSnapshot(null, null, 0), error: 'Ollama Cloud usage is unavailable. Select an endpoint with an API key.' };
      }
      const now = Date.now();
      for (const [identity, account] of accounts) {
        if (!account.pending && now > account.retryAt + IDLE_MS) accounts.delete(identity);
      }
      let account = accounts.get(selected.identity);
      if (!account) {
        account = { reading: unavailable, observedAt: 0, retryAt: 0, failures: 0 };
        accounts.set(selected.identity, account);
      }
      if (!account.pending && now >= account.retryAt) {
        const current = account;
        current.pending = refresh(current, selected.key).finally(() => { current.pending = undefined; });
      }
      await account.pending;
      const current = binding(workspace);
      if (!current.enabled) return null;
      if (current.identity !== selected.identity || current.endpointId !== selected.endpointId) {
        return ollamaUsageSnapshot(null, null, 0);
      }
      return ollamaUsageSnapshot(account.reading.balance, account.reading.history, account.observedAt, Date.now());
    },
  };
}
