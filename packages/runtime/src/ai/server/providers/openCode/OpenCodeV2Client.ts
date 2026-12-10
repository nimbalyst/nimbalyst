/**
 * Client for the OpenCode CLI 2.x server (#2029).
 *
 * OpenCode 2.x replaced the 1.x HTTP API: routes moved under `/api/*`, the
 * server requires basic auth, a session's directory travels in the
 * `x-opencode-directory` header, and the event stream speaks a new vocabulary
 * (`session.text.delta`, `session.tool.called`, `session.execution.succeeded`,
 * ...). Shapes here were recorded from a real `opencode serve` 2.5.1; see
 * `__tests__/fixtures/opencode-2.5.1.json`.
 *
 * This adapter presents the same surface as the 1.x SDK client and translates
 * 2.x events into the 1.x event shapes. Persisted OpenCode raw events are read
 * back by the transcript parser, the mobile sync filter and the text
 * coalescer, all of which understand only the 1.x shapes, so translating at the
 * edge keeps every one of them working unchanged.
 */

import type { OpenCodeClientLike, OpenCodeSSEEvent } from '../../protocols/OpenCodeSDKProtocol';

export const OPENCODE_V2_USERNAME = 'opencode';

/** `opencode serve` 2.x prints its generated password on stdout when none is configured. */
export function parseOpenCodeServerPassword(output: string): string | null {
  const match = output.match(/server password (\S+)/);
  return match ? match[1] : null;
}

export interface OpenCodeV2ClientOptions {
  baseUrl: string;
  password: string;
  /** Defaults to the global fetch, read at call time. */
  fetchImpl?: typeof fetch;
  /** How long `provider.list` waits for a directory's providers to load. */
  catalogLoadTimeoutMs?: number;
  catalogRetryIntervalMs?: number;
}

/** Surface of the 2.x client: the protocol's client plus the catalog reads. */
export type OpenCodeV2Client = OpenCodeClientLike & {
  provider: { list(options?: { query?: { directory?: string } }): Promise<{ data?: any }> };
  app: { agents(options?: { query?: { directory?: string } }): Promise<{ data?: any }> };
};

interface RequestOptions {
  directory?: string;
  body?: unknown;
  signal?: AbortSignal;
}

type V2Event = {
  type: string;
  created?: number;
  data?: Record<string, any>;
};

/**
 * Stateful translator from 2.x events to 1.x-shaped events. One per event
 * stream: it remembers each tool call's name and input and each assistant
 * message's model, which 2.x reports on earlier events than the ones that need
 * them.
 */
export class OpenCodeV2EventTranslator {
  private readonly toolNames = new Map<string, string>();
  private readonly toolInputs = new Map<string, Record<string, unknown>>();
  private readonly messageModels = new Map<string, { providerID: string; modelID: string }>();

  translate(event: V2Event): OpenCodeSSEEvent[] {
    const data = (event.data ?? {}) as Record<string, any>;
    const sessionID = typeof data.sessionID === 'string' ? data.sessionID : undefined;
    const messageID = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : undefined;

    switch (event.type) {
      case 'server.connected':
        return [{ type: 'server.connected', properties: {} }];

      case 'session.text.delta': {
        if (typeof data.delta !== 'string' || !data.delta) return [];
        return [{
          type: 'message.part.delta',
          properties: {
            sessionID,
            messageID,
            partID: `${messageID}:text:${data.ordinal ?? 0}`,
            field: 'text',
            delta: data.delta,
          },
        }];
      }

      case 'session.reasoning.ended': {
        if (typeof data.text !== 'string' || !data.text) return [];
        return [{
          type: 'message.part.updated',
          properties: {
            part: {
              id: `${messageID}:reasoning:${data.ordinal ?? 0}`,
              sessionID,
              messageID,
              type: 'reasoning',
              text: data.text,
              time: { end: event.created },
            },
          },
        }];
      }

      case 'session.tool.input.started':
        if (typeof data.id === 'string' && typeof data.name === 'string') {
          this.toolNames.set(data.id, data.name);
        }
        return [];

      case 'session.tool.called': {
        const input = isRecord(data.input) ? data.input : {};
        this.toolInputs.set(data.id, input);
        return [this.toolPart(sessionID, messageID, data.id, { status: 'running', input })];
      }

      case 'session.tool.success': {
        const output = Array.isArray(data.content)
          ? data.content
              .filter((c: any) => c && c.type === 'text' && typeof c.text === 'string')
              .map((c: any) => c.text)
              .join('')
          : '';
        return [this.toolPart(sessionID, messageID, data.id, {
          status: 'completed',
          input: this.toolInputs.get(data.id) ?? {},
          output,
          ...(isRecord(data.metadata) ? { metadata: data.metadata } : {}),
        })];
      }

      case 'session.tool.failed':
        return [this.toolPart(sessionID, messageID, data.id, {
          status: 'error',
          input: this.toolInputs.get(data.id) ?? {},
          error: errorMessage(data.error) ?? 'Tool execution failed',
        })];

      case 'session.step.started':
        if (messageID && isRecord(data.model) && typeof data.model.id === 'string') {
          this.messageModels.set(messageID, {
            providerID: String(data.model.providerID ?? ''),
            modelID: data.model.id,
          });
        }
        return [];

      case 'session.step.ended': {
        const model = messageID ? this.messageModels.get(messageID) : undefined;
        return [{
          type: 'message.updated',
          properties: {
            info: {
              id: messageID,
              sessionID,
              role: 'assistant',
              ...(model ?? {}),
              ...(isRecord(data.tokens) ? { tokens: data.tokens } : {}),
              ...(typeof data.cost === 'number' ? { cost: data.cost } : {}),
              ...(typeof data.finish === 'string' ? { finish: data.finish } : {}),
            },
          },
        }];
      }

      case 'session.execution.succeeded':
      case 'session.execution.interrupted':
        return [{ type: 'session.idle', properties: { sessionID } }];

      case 'session.execution.failed':
        return [
          {
            type: 'session.error',
            properties: {
              sessionID,
              error: {
                name: isRecord(data.error) && typeof data.error.type === 'string' ? data.error.type : 'UnknownError',
                data: { message: errorMessage(data.error) ?? 'OpenCode session failed' },
              },
            },
          },
          { type: 'session.idle', properties: { sessionID } },
        ];

      case 'permission.asked': {
        const source = isRecord(data.source) ? data.source : {};
        return [{
          type: 'permission.asked',
          properties: {
            id: data.id,
            sessionID,
            permission: data.action,
            patterns: Array.isArray(data.resources) ? data.resources : [],
            always: Array.isArray(data.save) ? data.save : [],
            metadata: {},
            ...(typeof source.messageID === 'string' || typeof source.id === 'string'
              ? { tool: { messageID: source.messageID, callID: source.id } }
              : {}),
          },
        }];
      }

      case 'permission.replied':
        return [{
          type: 'permission.replied',
          properties: { sessionID, requestID: data.requestID, reply: data.reply },
        }];

      case 'file.edited':
      case 'session.error':
        return [{ type: event.type, properties: data }];

      default:
        // Everything else (deltas folded into the events above, progress,
        // inbox bookkeeping, global project/mcp/integration updates) is
        // dropped rather than passed through, so 2.x shapes never reach the
        // 1.x consumers of persisted raw events.
        return [];
    }
  }

  private toolPart(
    sessionID: string | undefined,
    messageID: string | undefined,
    callID: string,
    state: Record<string, unknown>,
  ): OpenCodeSSEEvent {
    return {
      type: 'message.part.updated',
      properties: {
        part: {
          id: callID,
          callID,
          sessionID,
          messageID,
          type: 'tool',
          tool: this.toolNames.get(callID) ?? 'unknown',
          state,
        },
      },
    };
  }
}

/**
 * Parse a `text/event-stream` body into JSON payloads. Only `data:` lines are
 * read; comments (`: heartbeat`) and other fields are ignored.
 */
export async function* parseServerSentEvents(
  body: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];
  const iterable: AsyncIterable<Uint8Array> =
    Symbol.asyncIterator in (body as any) ? (body as AsyncIterable<Uint8Array>) : readableToIterable(body as ReadableStream<Uint8Array>);

  const flush = function* (): Generator<unknown> {
    if (dataLines.length === 0) return;
    const payload = dataLines.join('\n');
    dataLines = [];
    try {
      yield JSON.parse(payload);
    } catch {
      // A malformed frame is skipped; the stream continues.
    }
  };

  for await (const chunk of iterable) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (line === '') {
        yield* flush();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
  }
  yield* flush();
}

async function* readableToIterable(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** Map 2.x `/api/model` + `/api/provider` onto the 1.x `provider.list` payload. */
export function mapV2ModelCatalog(models: unknown, providers: unknown): {
  all: Array<{ id: string; name: string; models: Record<string, unknown> }>;
  connected: string[];
  default: Record<string, string>;
} {
  const providerList = Array.isArray(providers) ? providers.filter(isRecord) : [];
  const byId = new Map<string, { id: string; name: string; models: Record<string, unknown> }>();
  for (const provider of providerList) {
    if (typeof provider.id !== 'string') continue;
    byId.set(provider.id, {
      id: provider.id,
      name: typeof provider.name === 'string' ? provider.name : provider.id,
      models: {},
    });
  }
  for (const model of Array.isArray(models) ? models.filter(isRecord) : []) {
    if (model.enabled === false) continue;
    const providerID = typeof model.providerID === 'string' ? model.providerID : null;
    const modelID = typeof model.modelID === 'string' ? model.modelID : (typeof model.id === 'string' ? model.id : null);
    if (!providerID || !modelID) continue;
    let provider = byId.get(providerID);
    if (!provider) {
      provider = { id: providerID, name: providerID, models: {} };
      byId.set(providerID, provider);
    }
    const capabilities = isRecord(model.capabilities) ? model.capabilities : {};
    const input = Array.isArray(capabilities.input) ? capabilities.input : ['text'];
    const output = Array.isArray(capabilities.output) ? capabilities.output : ['text'];
    const cost = Array.isArray(model.cost) && isRecord(model.cost[0]) ? model.cost[0] : null;
    const limit = isRecord(model.limit) ? model.limit : {};
    provider.models[modelID] = {
      id: modelID,
      name: typeof model.name === 'string' ? model.name : modelID,
      limit: { context: Number(limit.context) || 0, output: Number(limit.output) || 0 },
      ...(typeof model.status === 'string' ? { status: model.status } : {}),
      temperature: capabilities.temperature === true,
      reasoning: Array.isArray(model.variants) && model.variants.length > 0,
      attachment: input.some((m: unknown) => m !== 'text'),
      tool_call: capabilities.tools === true,
      modalities: { input, output },
      ...(cost
        ? {
            cost: {
              input: Number(cost.input) || 0,
              output: Number(cost.output) || 0,
              cache_read: Number(cost.cache?.read) || 0,
              cache_write: Number(cost.cache?.write) || 0,
            },
          }
        : {}),
    };
  }
  const connected = providerList
    .filter((p) => typeof p.id === 'string' && p.activation !== 'disabled')
    .map((p) => p.id as string);
  return { all: [...byId.values()], connected, default: {} };
}

type Effect = 'ask' | 'allow' | 'deny';

/** Last matching rule wins, as the 2.x agent rule lists are ordered general to specific. */
function effectFor(rules: unknown[], action: string): Effect | undefined {
  let effect: Effect | undefined;
  for (const rule of rules) {
    if (!isRecord(rule)) continue;
    if ((rule.action === action || rule.action === '*') && rule.resource === '*'
      && (rule.effect === 'ask' || rule.effect === 'allow' || rule.effect === 'deny')) {
      effect = rule.effect;
    }
  }
  return effect;
}

/** Map 2.x `/api/agent` onto the 1.x `app.agents` payload. Hidden internal agents are dropped. */
export function mapV2Agents(agents: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(agents)) return [];
  return agents.filter(isRecord).filter((agent) => agent.hidden !== true && typeof agent.id === 'string').map((agent) => {
    const rules = Array.isArray(agent.permissions) ? agent.permissions : [];
    const webfetch = effectFor(rules, 'webfetch');
    return {
      name: agent.id,
      ...(typeof agent.description === 'string' ? { description: agent.description } : {}),
      mode: agent.mode,
      builtIn: false,
      permission: {
        edit: effectFor(rules, 'edit') ?? 'allow',
        bash: { '*': effectFor(rules, 'shell') ?? 'allow' },
        ...(webfetch ? { webfetch } : {}),
      },
    };
  });
}

type PromptPart = { type: string; text?: string; url?: string; mime?: string; filename?: string };

export function createOpenCodeV2Client(options: OpenCodeV2ClientOptions): OpenCodeV2Client {
  const baseUrl = options.baseUrl.replace(/\/$/, '');
  const authorization = `Basic ${Buffer.from(`${OPENCODE_V2_USERNAME}:${options.password}`).toString('base64')}`;
  const doFetch = (url: string, init: RequestInit) => (options.fetchImpl ?? globalThis.fetch)(url, init);

  async function request(method: string, path: string, req: RequestOptions = {}): Promise<any> {
    const headers: Record<string, string> = { authorization };
    // Header values must be ByteStrings, so a Unicode path would make fetch
    // throw. The 2.x server percent-decodes this header (observed on 2.5.1),
    // so encoding round-trips any path, including a literal `%` in it.
    if (req.directory) headers['x-opencode-directory'] = encodeURIComponent(req.directory);
    if (req.body !== undefined) headers['content-type'] = 'application/json';
    const response = await doFetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
    });
    const text = response.status === 204 ? '' : await response.text();
    let parsed: any;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }
    if (!response.ok) {
      const detail = parsed && typeof parsed.message === 'string'
        ? parsed.message
        : (text.slice(0, 200) || response.statusText);
      throw new Error(`OpenCode ${method} ${path} failed (${response.status}): ${detail}`);
    }
    return parsed;
  }

  async function openEventStream(): Promise<{ stream: AsyncIterable<OpenCodeSSEEvent> }> {
    const controller = new AbortController();
    const response = await doFetch(`${baseUrl}/api/event`, {
      method: 'GET',
      headers: { authorization, accept: 'text/event-stream' },
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      throw new Error(`OpenCode event stream failed (${response.status})`);
    }
    const body = response.body as unknown as ReadableStream<Uint8Array>;
    const translator = new OpenCodeV2EventTranslator();
    async function* stream(): AsyncGenerator<OpenCodeSSEEvent> {
      try {
        for await (const raw of parseServerSentEvents(body)) {
          if (!isRecord(raw) || typeof raw.type !== 'string') continue;
          for (const event of translator.translate(raw as V2Event)) {
            yield event;
          }
        }
      } finally {
        // The consumer stops at session idle; close the connection.
        controller.abort();
      }
    }
    return { stream: stream() };
  }

  const sessionPath = (opts: Record<string, any>) => `/api/session/${encodeURIComponent(String(opts?.path?.id ?? ''))}`;
  const directoryOf = (opts: Record<string, any> | undefined) => opts?.query?.directory as string | undefined;

  return {
    postSessionIdPermissionsPermissionId: async (opts) => {
      try {
        await request(
          'POST',
          `/api/session/${encodeURIComponent(opts.path.id)}/permission/${encodeURIComponent(opts.path.permissionID)}/reply`,
          { directory: opts.query?.directory, body: { decision: opts.body.response } },
        );
        return { data: true };
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
    session: {
      create: async (opts) => {
        const directory = directoryOf(opts);
        const result = await request('POST', '/api/session', {
          directory,
          body: directory ? { location: { directory } } : {},
        });
        return { data: result?.data };
      },
      list: async (opts) => {
        const result = await request('GET', '/api/session', { directory: directoryOf(opts) });
        return { data: Array.isArray(result?.data) ? result.data : [] };
      },
      prompt: async (opts) => {
        const directory = directoryOf(opts);
        const body = (opts.body ?? {}) as { parts?: PromptPart[]; model?: { providerID: string; modelID: string }; agent?: string };
        // 2.x selects model and agent per session, not per prompt.
        if (body.model) {
          await request('POST', `${sessionPath(opts)}/model`, {
            directory,
            body: { model: { id: body.model.modelID, providerID: body.model.providerID } },
          });
        }
        if (body.agent) {
          await request('POST', `${sessionPath(opts)}/agent`, { directory, body: { agent: body.agent } });
        }
        const parts = Array.isArray(body.parts) ? body.parts : [];
        const text = parts.filter((p) => p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n\n');
        const files = parts
          .filter((p) => p.type === 'file' && typeof p.url === 'string')
          .map((p) => ({
            uri: p.url as string,
            ...(p.mime ? { mime: p.mime } : {}),
            ...(p.filename ? { name: p.filename } : {}),
          }));
        const result = await request('POST', `${sessionPath(opts)}/prompt`, {
          directory,
          body: { text, ...(files.length > 0 ? { files } : {}) },
        });
        return { data: result?.data };
      },
      abort: async (opts) => {
        const result = await request('POST', `${sessionPath(opts)}/interrupt`, { directory: directoryOf(opts), body: {} });
        return { data: result };
      },
      summarize: async (opts) => {
        try {
          await request('POST', `${sessionPath(opts)}/compact`, { directory: directoryOf(opts), body: {} });
          return { data: true };
        } catch (error) {
          return { error: error instanceof Error ? error.message : String(error) };
        }
      },
    },
    command: {
      list: async (opts) => {
        const result = await request('GET', '/api/command', { directory: directoryOf(opts) });
        if (!Array.isArray(result?.data)) return { data: undefined };
        return {
          data: result.data
            .filter((c: unknown) => isRecord(c) && typeof c.name === 'string')
            .map((c: Record<string, unknown>) => ({
              name: c.name as string,
              ...(typeof c.description === 'string' ? { description: c.description } : {}),
              template: '',
            })),
        };
      },
    },
    global: { event: () => openEventStream() },
    event: { subscribe: () => openEventStream() },
    mcp: {
      // Runtime registration is under `/api/experimental` in 2.x; the config
      // shape (`local` with `command`/`environment`, `remote` with
      // `url`/`headers`) is the same as 1.x.
      add: async (opts) => {
        const name = String((opts as any)?.body?.name ?? '');
        await request('PUT', `/api/experimental/mcp/${encodeURIComponent(name)}`, {
          directory: directoryOf(opts),
          body: { config: (opts as any)?.body?.config },
        });
        return { data: true };
      },
    },
    provider: {
      list: async (opts) => {
        const directory = directoryOf(opts);
        // The first catalog request for a directory the server has not loaded
        // yet answers with empty lists; the providers appear shortly after.
        // Retry briefly so an empty answer is not cached as the catalog.
        const deadline = Date.now() + (options.catalogLoadTimeoutMs ?? 3000);
        let models: any;
        let providers: any;
        while (true) {
          [models, providers] = await Promise.all([
            request('GET', '/api/model', { directory }),
            request('GET', '/api/provider', { directory }),
          ]);
          const loaded = (Array.isArray(models?.data) && models.data.length > 0)
            || (Array.isArray(providers?.data) && providers.data.length > 0);
          if (loaded || Date.now() >= deadline) break;
          await new Promise((resolve) => setTimeout(resolve, options.catalogRetryIntervalMs ?? 250));
        }
        if (!Array.isArray(models?.data)) return { data: undefined };
        return { data: mapV2ModelCatalog(models.data, providers?.data) };
      },
    },
    app: {
      agents: async (opts) => {
        const result = await request('GET', '/api/agent', { directory: directoryOf(opts) });
        return { data: Array.isArray(result?.data) ? mapV2Agents(result.data) : undefined };
      },
    },
  };
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string | undefined {
  if (typeof error === 'string') return error;
  if (isRecord(error) && typeof error.message === 'string') return error.message;
  return undefined;
}
