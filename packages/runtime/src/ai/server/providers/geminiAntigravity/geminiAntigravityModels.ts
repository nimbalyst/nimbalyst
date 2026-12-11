import type { AntigravityModelInfo, AntigravityServerManager } from './AntigravityServerManager';

/** `apiProvider` value the language server reports for Google-served models. */
const GOOGLE_API_PROVIDER = 'API_PROVIDER_GOOGLE_GEMINI';

/**
 * Oldest Flash generation still offered in the picker, as `[major, minor]`.
 *
 * The backend retires Flash generations well before the language server stops
 * listing them: `gemini-3-flash-agent` is still in `GetAvailableModels` (as
 * "Gemini 3.5 Flash (High)") on Antigravity 2.12.2, but a turn against it now
 * fails with "Gemini 3.5 Flash is no longer available. Please switch to Gemini
 * 3.7 Flash in the latest version of Antigravity." -- #1519. Entitlement does
 * not catch this either; the account is still entitled to a model the backend
 * refuses to serve. So the catalog alone cannot be trusted and the floor has
 * to be explicit.
 *
 * A floor rather than a fixed list so the next generation is picked up without
 * a code change: when 3.9 Flash lands, discovery offers it and only the
 * retired tiers stay hidden.
 */
const MIN_FLASH_GENERATION: readonly [major: number, minor: number] = [3, 7];

/**
 * Matches the Flash agent labels and nothing else.
 *
 * Anchored on both ends deliberately. The catalog also carries "Gemini 3.5
 * Flash Lite" and "Gemini 3.1 Flash Image", which are different products that
 * happen to share the prefix -- an unanchored match would drag them in.
 */
const FLASH_LABEL = /^Gemini (\d+)(?:\.(\d+))? Flash(?: \((?:High|Medium|Low|XHigh)\))?$/;

/** Non-agent Google products that can appear in `GetAvailableModels`. */
const NON_AGENT_MODEL_LABEL = /\b(?:Image|Imagen|Lite|Embedding|Audio|TTS|Speech|Video|Veo|Live)\b/i;
const NON_AGENT_MODEL_KEY = /(?:^|[-_])(?:image|imagen|lite|embedding|audio|tts|speech|video|veo|live|tab)(?:$|[-_])/i;

/**
 * Generation of a Flash agent label as `[major, minor]`, or null when the
 * label is not a Flash agent at all.
 */
function flashGeneration(displayName: string): [number, number] | null {
  const match = FLASH_LABEL.exec(displayName);
  if (!match) return null;
  return [Number(match[1]), match[2] === undefined ? 0 : Number(match[2])];
}

/**
 * True when `displayName` is a Flash agent at or above `MIN_FLASH_GENERATION`.
 *
 * Compared component-wise rather than as a decimal so a future "Gemini 3.10
 * Flash" sorts after 3.9 instead of before 3.2.
 */
export function isOfferedFlashModel(displayName: string): boolean {
  const generation = flashGeneration(displayName);
  if (!generation) return false;
  const [major, minor] = generation;
  const [minMajor, minMinor] = MIN_FLASH_GENERATION;
  return major !== minMajor ? major > minMajor : minor >= minMinor;
}

/**
 * True when a Google catalog model should be offered in the picker.
 *
 * Accepts current/future Flash agent tiers (`>= MIN_FLASH_GENERATION`) as well
 * as top-tier non-Flash Gemini models (e.g. Gemini 4 Hydrogen/Carbon/Neon,
 * Gemini Pro), while still rejecting retired Flash tiers (#1519), unlabelled
 * internal slots, and non-agent products such as Image/Lite/Embedding models.
 */
export function isOfferedGeminiModel(displayName: string, key = ''): boolean {
  const trimmed = displayName.trim();
  if (!trimmed) return false;
  if (/\bFlash\b/i.test(trimmed)) return isOfferedFlashModel(trimmed);
  if (!/^Gemini\s+\S/i.test(trimmed)) return false;
  if (NON_AGENT_MODEL_LABEL.test(trimmed) || NON_AGENT_MODEL_KEY.test(key)) return false;
  return true;
}

// A picker opened before the server starts cannot know a concrete model ID.
export const DEFAULT_GEMINI_MODEL_KEY = 'flash-auto';
const desktopDefault = { key: DEFAULT_GEMINI_MODEL_KEY, displayName: 'Gemini (Desktop default)' };
const SAVED_FLASH_KEY = /^gemini-(\d+(?:\.\d+)?)-flash-(high|medium|low)$/;

/**
 * Strip the `antigravity-gemini-agent:` namespace off a stored model id.
 *
 * The host persists the namespaced form; the language server only knows the
 * bare key. Callers may hand us either.
 */
export function bareGeminiModelKey(raw: string | undefined | null): string {
  if (!raw) return DEFAULT_GEMINI_MODEL_KEY;
  return raw.includes(':') ? raw.split(':').slice(1).join(':') : raw;
}

interface GeminiAccountModels {
  configured: ReadonlySet<string>;
  disabled: ReadonlySet<string>;
  labels: ReadonlyMap<string, string>;
}

/**
 * Filter the language server's model catalog down to pickable Google Gemini
 * agent models. Newer servers advertise a unified Flash slot via `tieredFlash`;
 * all other models are gated on account entitlement (`clientModelConfigs`),
 * enabled status, and `isOfferedGeminiModel`.
 */
export function selectGeminiModels(
  catalog: Map<string, AntigravityModelInfo>,
  entitledEnums: ReadonlySet<string>,
  disabledEnums: ReadonlySet<string> = new Set(),
  entitledLabels: ReadonlyMap<string, string> = new Map(),
): Array<{ key: string; displayName: string }> {
  const enumsWithOwnLabel = new Set<string>();
  for (const info of catalog.values()) {
    if (info.enum && (info.tieredFlash || info.displayName.trim())) {
      enumsWithOwnLabel.add(info.enum);
    }
  }

  const out: Array<{ key: string; displayName: string }> = [];
  for (const info of catalog.values()) {
    if (info.apiProvider !== GOOGLE_API_PROVIDER || !info.enum || info.disabled || disabledEnums.has(info.enum)) continue;
    const ownName = info.displayName.trim();
    if (info.tieredFlash) {
      const version = /^gemini-(\d+(?:\.\d+)?)-flash-tiered$/.exec(info.key)?.[1];
      const displayName = ownName || entitledLabels.get(info.enum) || (version ? `Gemini ${version} Flash` : 'Gemini Flash');
      if (version && !isOfferedFlashModel(`Gemini ${version} Flash`)) continue;
      out.push({ key: info.key, displayName });
    } else if (!entitledEnums.size) {
      // Entitlement unknown (GetUserStatus failed or listed nothing): nothing
      // says which non-Flash models this account may use, so offer only the
      // current Flash agent, as before #2068.
      if (isOfferedFlashModel(ownName)) out.push({ key: info.key, displayName: ownName });
    } else if (entitledEnums.has(info.enum)) {
      const displayName = ownName || (enumsWithOwnLabel.has(info.enum) ? '' : (entitledLabels.get(info.enum) ?? ''));
      if (!isOfferedGeminiModel(displayName, info.key)) continue;
      out.push({ key: info.key, displayName });
    }
  }
  return out.sort((a, b) => a.displayName.localeCompare(b.displayName, 'en', { numeric: true }));
}

function accountModels(userStatus: unknown): GeminiAccountModels {
  const configured = new Set<string>();
  const disabled = new Set<string>();
  const labels = new Map<string, string>();
  const configs = (userStatus as {
    cascadeModelConfigData?: {
      clientModelConfigs?: Array<{
        modelOrAlias?: { model?: string };
        label?: string;
        disabled?: boolean;
      }>;
    };
  } | null)?.cascadeModelConfigData?.clientModelConfigs;
  for (const config of Array.isArray(configs) ? configs : []) {
    const model = config?.modelOrAlias?.model;
    if (!model) continue;
    configured.add(model);
    if (config.disabled) disabled.add(model);
    const label = typeof config.label === 'string' ? config.label.trim() : '';
    if (label) labels.set(model, label);
  }
  return { configured, disabled, labels };
}

export function isDesktopFlashSelection(key: string): boolean {
  return key === DEFAULT_GEMINI_MODEL_KEY || SAVED_FLASH_KEY.test(key);
}

/**
 * Resolve a cold-start default or a missing saved Flash tier against today's
 * account catalog.
 *
 * A saved Flash tier only upgrades to an equal-or-newer Flash generation.
 * The cold-start default prefers Flash when available. When the account
 * entitles only non-Flash models it takes the first offered model in the
 * account's own `clientModelConfigs` order, the order Antigravity lists them
 * in, rather than guessing from names or effort suffixes.
 */
export function resolveDesktopFlashSelection(key: string, catalog: Map<string, AntigravityModelInfo>, userStatus: unknown): string | undefined {
  const { configured, disabled, labels } = accountModels(userStatus);
  const saved = SAVED_FLASH_KEY.exec(key);
  const allChoices = selectGeminiModels(catalog, configured, disabled, labels)
    .sort((a, b) => b.displayName.localeCompare(a.displayName, 'en', { numeric: true }));

  const flashChoices = allChoices.filter(({ key: modelKey, displayName }) => {
    const isFlash = catalog.get(modelKey)?.tieredFlash || isOfferedFlashModel(displayName);
    if (!isFlash) return false;
    if (!saved) return true;
    const version = FLASH_LABEL.exec(displayName);
    if (!version) return false;
    const generation = version[2] ? version[1] + '.' + version[2] : version[1];
    return generation.localeCompare(saved[1], 'en', { numeric: true }) >= 0;
  });

  // Preserve the selected effort on older servers. A unified slot lets Google select the effort.
  const effort = saved?.[2] ?? 'medium';
  const pickPreferred = (choices: Array<{ key: string; displayName: string }>) =>
    choices.find(m => m.key.endsWith('-' + effort))
    ?? choices.find(m => catalog.get(m.key)?.tieredFlash)
    ?? (saved ? undefined : choices[0]);

  const flash = pickPreferred(flashChoices);
  if (flash) return catalog.get(flash.key)?.enum;
  if (saved) return undefined;
  const offeredEnums = new Set(allChoices.map(m => catalog.get(m.key)?.enum));
  for (const model of configured) {
    if (!disabled.has(model) && offeredEnums.has(model)) return model;
  }
  return undefined;
}

type GeminiModelChoice = { key: string; displayName: string };

/** The last list a server answered with, per server manager. */
const lastDiscovered = new WeakMap<AntigravityServerManager, GeminiModelChoice[]>();
/** When a discovery-triggered start last failed, per server manager. */
const lastFailedStart = new WeakMap<AntigravityServerManager, number>();
/** A failed start (not installed, not signed in, version gate) is not retried on every menu read. */
const FAILED_START_RETRY_MS = 5 * 60_000;

export interface DiscoverGeminiModelsOptions {
  /**
   * When no server is running, start one in the background the same way a
   * session does (ensureRunning: attach to an IDE hub, else spawn the shared
   * standalone server that later sessions reuse). The call never waits for
   * it; the next read finds the server and lists the account's models.
   * The catalog only comes from the language server, so this is the only way
   * to show the account's models before a session has started (#1895).
   */
  startIfIdle?: boolean;
}

/**
 * The account's pickable Gemini models.
 *
 * Asks the running language server when there is one. Without one, or when
 * the server fails to answer, it returns the last list a server gave, and
 * the version-independent desktop default before any server has answered.
 * It never waits for a server to start. A successful but empty catalog has
 * no pickable desktop model.
 */
export async function discoverGeminiModels(
  server: AntigravityServerManager,
  options: DiscoverGeminiModelsOptions = {},
): Promise<GeminiModelChoice[]> {
  const fallback = () => lastDiscovered.get(server) ?? [desktopDefault];
  try {
    const endpoint = await server.findRunningEndpoint();
    if (!endpoint) {
      if (options.startIfIdle) startInBackground(server);
      return fallback();
    }
    const [catalog, userStatus] = await Promise.all([
      server.getAvailableModels(endpoint),
      server.getUserStatus(endpoint).catch(() => null),
    ]);
    const { configured, disabled, labels } = accountModels(userStatus);
    const models = selectGeminiModels(catalog, configured, disabled, labels);
    lastDiscovered.set(server, models);
    return models;
  } catch {
    return fallback();
  }
}

function startInBackground(server: AntigravityServerManager): void {
  const failedAt = lastFailedStart.get(server);
  if (failedAt !== undefined && Date.now() - failedAt < FAILED_START_RETRY_MS) return;
  // ensureRunning is single-flight, so concurrent menu reads share one start.
  server.ensureRunning().then(
    () => lastFailedStart.delete(server),
    () => lastFailedStart.set(server, Date.now()),
  );
}
