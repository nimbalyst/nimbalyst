import React from 'react';
import type { ProviderUsageSnapshot } from '../../../shared/providerUsage';

/** Codex-only detail: full rate-limit resets the account can redeem. */
export const CodexUsageExtras: React.FC<{ snapshot: ProviderUsageSnapshot }> = ({ snapshot }) => {
  const count = snapshot.extras?.codex?.rateLimitResetCredits?.availableCount ?? 0;
  if (count <= 0) return null;
  return (
    <div className="mb-3 last:mb-0 rounded-md bg-nim-tertiary px-3 py-2 text-[11px] leading-4 text-nim-muted">
      <span className="font-semibold text-nim">
        {count} full reset{count === 1 ? '' : 's'} available
      </span>
      <div className="mt-0.5">Redeem from Codex account usage when needed.</div>
    </div>
  );
};
