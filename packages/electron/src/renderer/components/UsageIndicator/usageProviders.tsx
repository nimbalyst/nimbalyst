/**
 * Per-provider presentation for the shared usage indicator and popover. Each
 * entry names the provider, its gutter item id (kept stable so hidden-item
 * settings carry over), its icon, status page, and any detail section of its
 * own. Everything else about the meters is provider-neutral.
 */

import React from 'react';
import type { ProviderUsageSnapshot, UsageProviderId } from '../../../shared/providerUsage';
import { CodexUsageExtras } from './CodexUsageExtras';

export interface UsageProviderUi {
  provider: UsageProviderId;
  displayName: string;
  /** NavigationGutter item id; also the test-id prefix. */
  gutterItemId: 'claude-usage' | 'codex-usage' | 'gemini-usage';
  /** `ProviderIcon` provider key and its color class. */
  icon: { provider: string; className: string };
  statusPage?: { label: string; url: string };
  /** Ask main for a read each time the popover opens (Gemini has no poll). */
  refreshOnOpen?: boolean;
  /** Provider-only detail, rendered after the meters. */
  Extras?: React.FC<{ snapshot: ProviderUsageSnapshot }>;
}

export const USAGE_PROVIDER_UI: Record<UsageProviderId, UsageProviderUi> = {
  claude: {
    provider: 'claude',
    displayName: 'Claude',
    gutterItemId: 'claude-usage',
    icon: { provider: 'claude-code', className: 'text-amber-500' },
    statusPage: { label: 'Anthropic Status Page', url: 'https://status.anthropic.com' },
  },
  codex: {
    provider: 'codex',
    displayName: 'Codex',
    gutterItemId: 'codex-usage',
    icon: { provider: 'openai-codex', className: 'text-emerald-500' },
    statusPage: { label: 'OpenAI Status Page', url: 'https://status.openai.com' },
    Extras: CodexUsageExtras,
  },
  gemini: {
    provider: 'gemini',
    displayName: 'Gemini',
    gutterItemId: 'gemini-usage',
    icon: { provider: 'gemini', className: 'text-blue-500' },
    refreshOnOpen: true,
  },
};
