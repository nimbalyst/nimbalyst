import { OLLAMA_CLOUD_ORIGIN, parseOllamaBalance, parseOllamaHistory } from '../../shared/ollamaAccountUsage';

const MAX_BODY_BYTES = 256 * 1024;
const TIMEOUT_MS = 15_000;
const BALANCE_URL = OLLAMA_CLOUD_ORIGIN + '/api/balance';
const HISTORY_URL = OLLAMA_CLOUD_ORIGIN + '/api/usage?range=7d&scope=self&group_by=model';

interface ReadResult {
  body?: unknown;
  failure?: 'refused' | 'rate-limited';
  retryAfterMs?: number;
}

async function read(url: string, key: string): Promise<ReadResult> {
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<ReadResult>(resolve => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({});
      }, TIMEOUT_MS);
    });
    const request = async (): Promise<ReadResult> => {
      const response = await fetch(url, {
        method: 'GET', redirect: 'error', signal: controller.signal,
        headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
      });
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 429) {
          const header = response.headers.get('retry-after') ?? '';
          const ms = Number(header) * 1000;
          return { failure: 'rate-limited', retryAfterMs: /^\d+$/.test(header) && Number.isSafeInteger(ms) ? ms : undefined };
        }
        return response.status === 401 || response.status === 403 ? { failure: 'refused' } : {};
      }
      if (controller.signal.aborted || !response.body
        || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')
        || Number(response.headers.get('content-length')) > MAX_BODY_BYTES) {
        void response.body?.cancel().catch(() => undefined);
        return {};
      }
      reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let body = '';
      let bytes = 0;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > MAX_BODY_BYTES) return {};
        body += decoder.decode(chunk.value, { stream: true });
      }
      return { body: JSON.parse(body + decoder.decode()) };
    };
    return await Promise.race([request(), timeout]);
  } catch {
    // Never forward a transport error, header or raw provider body.
    return {};
  } finally {
    clearTimeout(timer);
    controller.abort();
    void reader?.cancel().catch(() => undefined);
  }
}

/** Only this main-process client sends a key, and only to Ollama's documented URLs. */
export async function readOllamaAccount(key: string): Promise<{
  balance: ReturnType<typeof parseOllamaBalance>;
  history: ReturnType<typeof parseOllamaHistory>;
  retryAfterMs?: number;
}> {
  if (!key || /\s/.test(key)) return { balance: null, history: null };
  const balance = await read(BALANCE_URL, key);
  if (balance.failure) return { balance: null, history: null, retryAfterMs: balance.retryAfterMs };
  const history = await read(HISTORY_URL, key);
  if (history.failure === 'refused') return { balance: null, history: null };
  const activity = parseOllamaHistory(history.body);
  if (activity) activity.models = activity.models.filter(model => !model.name.includes(key));
  return { balance: parseOllamaBalance(balance.body), history: activity, retryAfterMs: history.retryAfterMs };
}
