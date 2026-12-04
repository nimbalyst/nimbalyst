/**
 * Resolves the provider-native workflow catalog (slash commands + skills) that
 * feeds the `/` typeahead, and the declared capabilities that say what the
 * catalog *means*.
 *
 * This replaces a per-provider fallback ladder that asked
 * `typeof provider.getSlashCommands === 'function'`, then, if the answer came
 * back empty, tried the next branch down. That shape had two failure modes and
 * both shipped: an empty catalog from a provider that genuinely has none fell
 * through to somebody else's list, and a provider that never implemented the
 * method was indistinguishable from one whose list happened to be empty
 * (#1251-#1254). Capability is now asked once, up front, and the answer decides
 * whether the catalog is read at all.
 */

import type { AIProvider, SlashCommandCatalogProvider } from '@nimbalyst/runtime/ai/server/AIProvider';
import { readProviderWorkflowCatalog } from '@nimbalyst/runtime/ai/server/AIProvider';
import {
  agentCapabilitiesForProviderType,
  type AgentCapabilities,
} from '@nimbalyst/runtime/ai/server/agentCapabilities';

export interface ProviderWorkflowCatalog {
  commands: string[];
  skills: string[];
  /** The provider's own description per native command, when it reports one. */
  commandDescriptions?: Record<string, string>;
  capabilities: AgentCapabilities;
}

export interface ProviderWorkflowCatalogDeps {
  /** Live provider instance for this session, if one has been created. */
  instance?: AIProvider | null;
  /**
   * Cross-session cache for a provider whose catalog is only learned from a
   * live session (claude-code learns its commands from the SDK init payload).
   * Consulted only when the capability is declared AND there is no live
   * instance, or the live instance reports its catalog as still pending. It
   * can never resurrect the old cross-provider fallthrough.
   */
  cachedCatalog?: () => { commands: string[]; skills: string[]; descriptions?: Record<string, string> };
  /**
   * The session's model, for a provider whose transports differ in what they
   * support (Gemini: `agy/*` runs `agy acp` and has native commands; other
   * models run the language server and have none). Only consulted when there
   * is no live instance; a live instance already knows its model.
   */
  model?: string | null;
}

export function resolveProviderWorkflowCatalog(
  providerType: string | null | undefined,
  deps: ProviderWorkflowCatalogDeps = {},
): ProviderWorkflowCatalog {
  const instance = deps.instance ?? null;
  // A live instance is authoritative: it can narrow the type-level declaration
  // to the transport actually running (Codex app-server vs legacy SDK).
  const capabilities = instance
    ? instance.getAgentCapabilities()
    : agentCapabilitiesForProviderType(providerType, deps.model);

  if (!capabilities.slashCommands && !capabilities.skills) {
    return { commands: [], skills: [], capabilities };
  }

  // A live instance whose agent has not reported its catalog yet is not an
  // authority on it (Gemini before agy's first `available_commands_update`);
  // the provider's own per-workspace cache stands in until it does.
  const catalogPending = (instance as SlashCommandCatalogProvider | null)?.isSlashCommandCatalogPending?.() === true;
  const catalog: { commands: string[]; skills: string[]; descriptions?: Record<string, string> } = instance && !catalogPending
    ? readProviderWorkflowCatalog(instance)
    : deps.cachedCatalog?.() ?? { commands: [], skills: [] };
  const descriptions = capabilities.slashCommands ? catalog.descriptions : undefined;

  return {
    commands: capabilities.slashCommands ? catalog.commands : [],
    skills: capabilities.skills ? catalog.skills : [],
    ...(descriptions && Object.keys(descriptions).length > 0 ? { commandDescriptions: descriptions } : {}),
    capabilities,
  };
}
