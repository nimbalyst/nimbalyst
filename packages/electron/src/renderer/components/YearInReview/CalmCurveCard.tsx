import React, { useState } from 'react';
import type { YearInReviewProfanityStats } from '../../../shared/yearInReview';

interface CalmCurveCardProps {
  profanity: YearInReviewProfanityStats;
}

export const CalmCurveCard: React.FC<CalmCurveCardProps> = ({ profanity }) => {
  const [showPolite, setShowPolite] = useState(false);

  const months = profanity.monthly;
  const maxRate = Math.max(
    4,
    ...months.map((m) => (showPolite ? Math.max(m.ratePer100, m.politeRatePer100) : m.ratePer100))
  );
  const yCeiling = Math.ceil(maxRate / 5) * 5 || 5;

  const width = 620;
  const height = 190;
  const padLeft = 36;
  const padRight = 18;
  const padTop = 18;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const xAt = (i: number) =>
    months.length <= 1 ? padLeft + plotW / 2 : padLeft + (i / (months.length - 1)) * plotW;
  const yAt = (val: number) => padTop + plotH - (Math.min(val, yCeiling) / yCeiling) * plotH;

  const profanityPath = months
    .map((m, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yAt(m.ratePer100).toFixed(1)}`)
    .join(' ');

  const areaPath =
    months.length > 0
      ? `${profanityPath} L ${xAt(months.length - 1).toFixed(1)} ${(padTop + plotH).toFixed(1)} L ${xAt(0).toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`
      : '';

  const politePath = months
    .map((m, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yAt(m.politeRatePer100).toFixed(1)}`)
    .join(' ');

  const yTicks = [0, Math.round(yCeiling / 3), Math.round((yCeiling * 2) / 3), yCeiling];

  return (
    <section className="rounded-xl border border-nim bg-nim-secondary p-4 flex flex-col justify-between">
      <div>
        <div className="flex items-start justify-between gap-2 mb-3">
          <div>
            <h3 className="text-[15px] font-semibold text-nim">
              The Calmer Curve: Profanity per 100 Prompts
            </h3>
            <p className="text-xs text-nim-muted mt-0.5">
              Scanned locally from your prompts (code blocks excluded). Private by default.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowPolite((v) => !v)}
            className="text-[11px] px-2.5 py-1 rounded-md border border-nim bg-nim text-nim-muted hover:text-nim whitespace-nowrap"
          >
            {showPolite ? 'Hide Politeness Line' : 'Overlay Politeness'}
          </button>
        </div>

        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full h-auto block overflow-visible"
          role="img"
          aria-label="Monthly profanity rate per 100 prompts"
        >
          <defs>
            <linearGradient id="yirCalmFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#f06a6a" stopOpacity="0.28" />
              <stop offset="100%" stopColor="#4fd1a5" stopOpacity="0.0" />
            </linearGradient>
            <linearGradient id="yirCalmLine" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#f06a6a" />
              <stop offset="55%" stopColor="#f2c063" />
              <stop offset="100%" stopColor="#4fd1a5" />
            </linearGradient>
          </defs>

          {yTicks.map((tick) => {
            const y = yAt(tick);
            return (
              <g key={tick}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={width - padRight}
                  y2={y}
                  stroke="currentColor"
                  strokeOpacity="0.1"
                />
                <text
                  x={padLeft - 8}
                  y={y + 3}
                  textAnchor="end"
                  fontSize="10"
                  fill="currentColor"
                  fillOpacity="0.45"
                  fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                >
                  {tick}
                </text>
              </g>
            );
          })}

          {areaPath && <path d={areaPath} fill="url(#yirCalmFill)" />}
          {profanityPath && (
            <path
              d={profanityPath}
              fill="none"
              stroke="url(#yirCalmLine)"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}

          {showPolite && politePath && (
            <path
              d={politePath}
              fill="none"
              stroke="#6395ff"
              strokeWidth="2"
              strokeDasharray="4 3"
              strokeLinecap="round"
            />
          )}

          {months.map((m, i) => (
            <g key={m.monthKey}>
              <circle
                cx={xAt(i)}
                cy={yAt(m.ratePer100)}
                r={m.prompts > 0 ? 3 : 2}
                fill={m.ratePer100 > 5 ? '#f06a6a' : '#4fd1a5'}
              >
                <title>{`${m.label}: ${m.ratePer100} / 100 prompts (${m.profanityCount} in ${m.prompts} prompts)`}</title>
              </circle>
              <text
                x={xAt(i)}
                y={height - 8}
                textAnchor="middle"
                fontSize="10"
                fill="currentColor"
                fillOpacity="0.5"
                fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              >
                {m.label}
              </text>
            </g>
          ))}
        </svg>
      </div>

      <div className="mt-3 space-y-2.5">
        <div className="grid grid-cols-3 gap-2">
          <div className="rounded-lg border border-nim bg-nim p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-nim-muted">H2 vs H1 Shift</div>
            <div
              className="text-sm font-semibold mt-0.5 tabular-nums"
              style={{
                color:
                  profanity.halfYearChangePct !== null && profanity.halfYearChangePct < 0
                    ? '#4fd1a5'
                    : undefined,
              }}
            >
              {profanity.halfYearChangePct !== null
                ? `${profanity.halfYearChangePct > 0 ? '+' : ''}${profanity.halfYearChangePct}%`
                : 'N/A'}
            </div>
            <div className="text-[11px] text-nim-muted">
              {profanity.totalProfanity} hits in {profanity.totalPrompts.toLocaleString()} prompts
            </div>
          </div>

          <div className="rounded-lg border border-nim bg-nim p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-nim-muted">Spiciest Day</div>
            <div className="text-sm font-semibold mt-0.5 tabular-nums">
              {profanity.spiciestDay ? profanity.spiciestDay.date : 'None'}
            </div>
            <div className="text-[11px] text-nim-muted truncate">
              {profanity.spiciestDay
                ? `${profanity.spiciestDay.count} hits${profanity.spiciestDay.sessionTitle ? ` · ${profanity.spiciestDay.sessionTitle}` : ''}`
                : 'Completely zen'}
            </div>
          </div>

          <div className="rounded-lg border border-nim bg-nim p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-nim-muted">Polite Prompts</div>
            <div className="text-sm font-semibold mt-0.5 tabular-nums" style={{ color: '#6395ff' }}>
              {profanity.totalPolite.toLocaleString()}
            </div>
            <div className="text-[11px] text-nim-muted">
              "thanks" / "please" hits
            </div>
          </div>
        </div>

        {profanity.topWords.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="text-nim-muted">Top triggers:</span>
            {profanity.topWords.map((w) => (
              <span
                key={w.label}
                className="px-2 py-0.5 rounded border border-nim bg-nim font-mono text-nim"
              >
                {w.label} <span className="text-nim-muted">{w.count}</span>
              </span>
            ))}
          </div>
        )}
      </div>
    </section>
  );
};
