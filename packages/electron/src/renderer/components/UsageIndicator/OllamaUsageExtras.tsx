import React from 'react';
import type { ProviderUsageSnapshot } from '../../../shared/providerUsage';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', currencyDisplay: 'code' });

export function OllamaUsageExtras({ snapshot }: { snapshot: ProviderUsageSnapshot }) {
  const usage = snapshot.extras?.ollama;
  if (!usage) return null;
  const { includedBalance, includedAllowance, purchasedBalance, history } = usage;
  return (
    <div className="ollama-usage-details mt-3 space-y-3 text-[12px] text-nim-muted">
      <dl className="m-0 space-y-1">
        {includedBalance !== undefined && (
          <div className="flex items-baseline justify-between gap-2">
            <dt>Included credits left</dt>
            <dd className="m-0 text-right text-nim">
              {usd.format(includedBalance)}{includedAllowance !== undefined ? ' / ' + usd.format(includedAllowance) : ''}
            </dd>
          </div>
        )}
        <div className="flex items-baseline justify-between gap-2">
          <dt>Purchased credits left</dt>
          <dd className="m-0 text-nim">{purchasedBalance === undefined ? 'Unavailable' : usd.format(purchasedBalance)}</dd>
        </div>
      </dl>
      <div>
        <div className="font-medium text-nim">Requests over 7 days</div>
        {history ? (
          <>
            <dl className="m-0 space-y-1">
              <div className="flex justify-between gap-2"><dt>Total</dt><dd className="m-0 text-nim">{history.requestCount.toLocaleString()}</dd></div>
              {history.models.slice(0, 5).map(({ name, requestCount }) => (
                <div key={name} className="flex justify-between gap-2">
                  <dt className="truncate" title={name}>{name}</dt>
                  <dd className="m-0 text-nim">{requestCount.toLocaleString()}</dd>
                </div>
              ))}
            </dl>
            {history.models.length > 5 && <div>Showing the 5 most-used models</div>}
            <div className="mt-1 text-[11px]">Recent requests may take time to appear.</div>
          </>
        ) : <div>Unavailable</div>}
      </div>
    </div>
  );
}
