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
const FLASH_LABEL = /^Gemini (\d+)(?:\.(\d+))? Flash(?: \((?:High|Medium|Low)\))?$/;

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

// A picker opened before the server starts cannot know a concrete model ID.
export const DEFAULT_GEMINI_MODEL_KEY = 'flash-auto';
const desktopDefault = { key: DEFAULT_GEMINI_MODEL_KEY, displayName: 'Gemini Flash (Desktop default)' };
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
}

/** Older servers list each effort as a model. Newer servers advertise one Flash slot separately. */
export function selectGeminiModels(
  catalog: Map<string, AntigravityModelInfo>,
  entitledEnums: ReadonlySet<string>,
  disabledEnums: ReadonlySet<string> = new Set(),
): Array<{ key: string; displayName: string }> {
  const out: Array<{ key: string; displayName: string }> = [];
  for (const info of catalog.values()) {
    if (info.apiProvider !== GOOGLE_API_PROVIDER || !info.enum || info.disabled || disabledEnums.has(info.enum)) continue;
    if (info.tieredFlash) {
      const version = /^gemini-(\d+(?:\.\d+)?)-flash-tiered$/.exec(info.key)?.[1];
      const displayName = info.displayName || (version ? `Gemini ${version} Flash` : 'Gemini Flash');
      if (version && !isOfferedFlashModel(`Gemini ${version} Flash`)) continue;
      out.push({ key: info.key, displayName });
    } else if ((!entitledEnums.size || entitledEnums.has(info.enum)) && isOfferedFlashModel(info.displayName)) {
      out.push({ key: info.key, displayName: info.displayName });
    }
  }
  return out.sort((a, b) => a.displayName.localeCompare(b.displayName));
}

function accountModels(userStatus: unknown): GeminiAccountModels {
  const configured = new Set<string>();
  const disabled = new Set<string>();
  const configs = (userStatus as {
    cascadeModelConfigData?: { clientModelConfigs?: Array<{ modelOrAlias?: { model?: string }; disabled?: boolean }> };
  } | null)?.cascadeModelConfigData?.clientModelConfigs;
  for (const config of Array.isArray(configs) ? configs : []) {
    const model = config?.modelOrAlias?.model;
    if (!model) continue;
    configured.add(model);
    if (config.disabled) disabled.add(model);
  }
  return { configured, disabled };
}

export function isDesktopFlashSelection(key: string): boolean {
  return key === DEFAULT_GEMINI_MODEL_KEY || SAVED_FLASH_KEY.test(key);
}

/** Resolve a cold-start default or a missing saved Flash tier against today's account catalog. */
export function resolveDesktopFlashSelection(key: string, catalog: Map<string, AntigravityModelInfo>, userStatus: unknown): string | undefined {
  const { configured, disabled } = accountModels(userStatus);
  const saved = SAVED_FLASH_KEY.exec(key);
  const choices = selectGeminiModels(catalog, configured, disabled)
    .filter(({ displayName }) => {
      if (!saved) return true;
      const version = FLASH_LABEL.exec(displayName);
      if (!version) return false;
      const generation = version[2] ? version[1] + '.' + version[2] : version[1];
      return generation.localeCompare(saved[1], 'en', { numeric: true }) >= 0;
    })
    .sort((a, b) => b.displayName.localeCompare(a.displayName, 'en', { numeric: true }));

  // Preserve the selected effort on older servers. A unified slot lets Google select the effort.
  const effort = saved?.[2] ?? 'medium';
  const replacement = choices.find(m => m.key.endsWith('-' + effort))
    ?? choices.find(m => catalog.get(m.key)?.tieredFlash)
    ?? (saved ? undefined : choices[0]);
  return replacement && catalog.get(replacement.key)?.enum;
}

/** Discover without spawning. A successful but empty catalog has no pickable desktop model. */
export async function discoverGeminiModels(server: AntigravityServerManager): Promise<Array<{ key: string; displayName: string }>> {
  try {
    const endpoint = await server.findRunningEndpoint();
    if (!endpoint) return [desktopDefault];
    const [catalog, userStatus] = await Promise.all([
      server.getAvailableModels(endpoint),
      server.getUserStatus(endpoint).catch(() => null),
    ]);
    const { configured, disabled } = accountModels(userStatus);
    return selectGeminiModels(catalog, configured, disabled);
  } catch {
    return [desktopDefault];
  }
}
