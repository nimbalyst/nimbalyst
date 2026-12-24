import {
  type ExtensionToolAnswer, type ExtensionToolCallIdentity, type ExtensionToolJson,
  type ExtensionToolPresented, type ExtensionToolResponse,
} from '@nimbalyst/runtime/ai/server/transcript/parsers/extensionToolRows';
import { attachInteractivePromptCall, type InteractivePromptCallExtra } from './interactivePromptKeepalive';

const MAX_VALUE_BYTES = 64 * 1024;
const MAX_TIMER_DELAY = 2_147_483_647;

export function extensionToolJson(value: unknown, maxBytes?: number, omitUndefined = false): ExtensionToolJson {
  let serialized: string;
  try {
    serialized = JSON.stringify(value, function (key, item) {
      // JSON.stringify normally drops or coerces unsupported values. Reject
      // the lossy cases so the widget can correct its answer and try again.
      const original: unknown = this[key];
      if (omitUndefined && original === undefined) return undefined;
      if (original !== item || (item !== null && typeof item === 'object' &&
        !Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) ||
        (typeof item === 'number' && !Number.isFinite(item)) ||
        ['undefined', 'function', 'symbol', 'bigint'].includes(typeof item)) {
        throw new TypeError('Expected a plain JSON value');
      }
      return item;
    });
    if (serialized === undefined) throw new TypeError('Expected a plain JSON value');
  } catch {
    throw new TypeError('Extension tools require a plain JSON value');
  }
  if (maxBytes !== undefined && Buffer.byteLength(serialized) > maxBytes) throw new RangeError('Extension tool JSON exceeds 64 KiB');
  return JSON.parse(serialized) as ExtensionToolJson;
}

interface WaitInput {
  sessionId: string;
  workspacePath?: string;
  projectPath?: string;
  provider?: string;
  owner: object;
  row: ExtensionToolPresented;
  timeoutMs?: number;
  request?: unknown;
  extra?: InteractivePromptCallExtra;
  onWindowClosed?: (closed: () => void) => () => void;
}

interface ActiveWait extends WaitInput {
  ready: boolean;
  settle: (answer: ExtensionToolAnswer) => Promise<boolean>;
}

export interface ExtensionToolWaitStore {
  append(sessionId: string, row: ExtensionToolPresented | ExtensionToolResponse): Promise<void>;
  readResponse(sessionId: string, waitId: string, notBefore: number): Promise<ExtensionToolResponse | undefined>;
  changed(input: WaitInput): void;
  pending(input: WaitInput, pending: boolean, answer?: ExtensionToolAnswer): void;
  canPresent?(input: WaitInput): Promise<boolean | undefined>;
}

function waitKey(sessionId: string, { callId, codexTurnId, codexEditGroupId }: ExtensionToolCallIdentity): string {
  return JSON.stringify([sessionId, callId, codexEditGroupId ?? codexTurnId]);
}

function responseFor(row: ExtensionToolPresented, answer: ExtensionToolAnswer): ExtensionToolResponse {
  const { version, callId, waitId, extensionId, toolName, codexTurnId, codexEditGroupId } = row;
  return { version, callId, waitId, extensionId, toolName, codexTurnId, codexEditGroupId, type: 'extension_tool_response', ...answer };
}

function answerFrom(row: ExtensionToolResponse): ExtensionToolAnswer {
  return row.status === 'submitted' ? { status: row.status, value: row.value } :
    { status: row.status, ...(row.reason !== undefined && { reason: row.reason }) };
}

export class ExtensionToolWaits {
  private readonly waits = new Map<string, ActiveWait>();

  constructor(private readonly store: ExtensionToolWaitStore) {}

  hasWaits(): boolean { return this.waits.size > 0; }

  listAwaiting(sessionId: string, owner: object): ExtensionToolCallIdentity[] {
    const identities: ExtensionToolCallIdentity[] = [];
    for (const wait of this.waits.values()) {
      if (!wait.ready || wait.sessionId !== sessionId || wait.owner !== owner) continue;
      const { version, callId, waitId, extensionId, toolName, codexTurnId, codexEditGroupId } = wait.row;
      identities.push({ version, callId, waitId, extensionId, toolName, codexTurnId, codexEditGroupId });
    }
    return identities;
  }

  wait(input: WaitInput): Promise<ExtensionToolAnswer> {
    const { row, sessionId } = input;
    const key = waitKey(sessionId, row);
    if (this.waits.has(key)) return Promise.reject(new Error('An extension tool is already waiting for this call'));
    const notBefore = Date.now();
    return new Promise<ExtensionToolAnswer>((resolve, reject) => {
      let claimed = false;
      let announced = false;
      let cleanedUp = false;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let detachCall: (() => void) | undefined;
      let detachWindow: (() => void) | undefined;
      const cleanup = (answer?: ExtensionToolAnswer) => {
        if (cleanedUp) return;
        cleanedUp = true;
        clearTimeout(deadline);
        detachCall?.();
        detachWindow?.();
        this.waits.delete(key);
        if (announced) this.store.pending(input, false, answer);
      };
      // All exits, including synchronous abort during attach, see the same
      // publication promise. Any response follows its corresponding start.
      const published = Promise.resolve().then(() => this.store.append(sessionId, row));
      const record: ActiveWait = {
        ...input,
        ready: false,
        settle: async answer => {
          if (claimed) return false;
          claimed = true;
          record.ready = false;
          try {
            await published;
            const response = responseFor(row, answer);
            await this.store.append(sessionId, response);
            const saved = await this.store.readResponse(sessionId, row.waitId, notBefore);
            if (!saved || saved.callId !== row.callId || saved.extensionId !== row.extensionId || saved.toolName !== row.toolName) {
              throw new Error('Could not read the persisted extension tool response');
            }
            const persistedAnswer = answerFrom(saved);
            cleanup(persistedAnswer);
            this.store.changed(input);
            resolve(persistedAnswer);
            return true;
          } catch (error) {
            cleanup();
            reject(error);
            throw error;
          }
        },
      };
      this.waits.set(key, record);

      const cancel = (reason: string) => {
        // wait() reports persistence failures to the MCP caller.
        void record.settle({ status: 'cancelled', reason }).catch(() => {});
      };
      detachWindow = input.onWindowClosed?.(() => cancel('window-closed'));
      detachCall = attachInteractivePromptCall({ request: input.request, extra: input.extra, toolName: row.toolName,
        onAbort: () => cancel('aborted') });

      void published.then(async () => {
        if (claimed) return;
        const renderable = await this.store.canPresent?.(input);
        if (claimed) return;
        if (renderable === false) {
          cancel('unrenderable');
          return;
        }
        record.ready = true;
        announced = true;
        this.store.pending(input, true);
        this.store.changed(input);
        if (input.timeoutMs !== undefined) {
          const end = Date.now() + input.timeoutMs;
          const schedule = () => {
            const remaining = end - Date.now();
            if (remaining <= 0) cancel('timeout');
            else deadline = setTimeout(schedule, Math.min(remaining, MAX_TIMER_DELAY));
          };
          schedule();
        }
      }).catch(error => {
        if (claimed) return;
        claimed = true;
        cleanup();
        reject(error);
      });
    });
  }

  private getAwaiting(sessionId: string, identity: ExtensionToolCallIdentity, owner: object): ActiveWait | undefined {
    const record = this.waits.get(waitKey(sessionId, identity));
    return record?.ready && record.owner === owner && identity.version === 1 &&
      record.row.waitId === identity.waitId && record.row.extensionId === identity.extensionId &&
      record.row.toolName === identity.toolName ? record : undefined;
  }

  isAwaiting(sessionId: string, identity: ExtensionToolCallIdentity, owner: object): boolean {
    return !!this.getAwaiting(sessionId, identity, owner);
  }

  getAwaitingWorkspace(sessionId: string, identity: ExtensionToolCallIdentity, owner: object): string | undefined {
    return this.getAwaiting(sessionId, identity, owner)?.workspacePath;
  }

  async submit(sessionId: string, identity: ExtensionToolCallIdentity, owner: object, value: unknown): Promise<boolean> {
    const record = this.getAwaiting(sessionId, identity, owner);
    return record ? record.settle({ status: 'submitted', value: extensionToolJson(value, MAX_VALUE_BYTES) }) : false;
  }

  async cancel(sessionId: string, identity: ExtensionToolCallIdentity, owner: object, reason?: unknown): Promise<boolean> {
    const record = this.getAwaiting(sessionId, identity, owner);
    if (!record) return false;
    if (reason !== undefined && typeof reason !== 'string') throw new TypeError('Cancellation reason must be a string');
    return record.settle({ status: 'cancelled', ...(reason !== undefined && { reason }) });
  }

  cancelWhere(matches: (input: WaitInput) => boolean, reason: string): void {
    for (const record of this.waits.values()) {
      if (matches(record)) void record.settle({ status: 'cancelled', reason }).catch(() => {});
    }
  }

  async reconcileOrphan(sessionId: string, row: ExtensionToolPresented): Promise<boolean> {
    if (this.waits.get(waitKey(sessionId, row))?.row.waitId === row.waitId) return false;
    if (await this.store.readResponse(sessionId, row.waitId, 0)) return false;
    await this.store.append(sessionId, responseFor(row, { status: 'cancelled', reason: 'app-restarted' }));
    return true;
  }
}
