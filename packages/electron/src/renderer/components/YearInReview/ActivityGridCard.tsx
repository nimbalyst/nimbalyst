import React, { useMemo, useState } from 'react';
import type { AgentProviderKey, YearInReviewDay, YearInReviewReport } from '../../../shared/yearInReview';

type ColorLens = 'agent' | 'github' | 'blue';
type GridMetric = 'all' | 'sessions' | 'prompts';

interface ActivityGridCardProps {
  report: YearInReviewReport;
}

const PROVIDER_META: Record<AgentProviderKey, { label: string; rgb: string; hex: string }> = {
  claude: { label: 'Claude Code', rgb: '232, 146, 99', hex: '#e89263' },
  codex: { label: 'Codex', rgb: '79, 209, 165', hex: '#4fd1a5' },
  gemini: { label: 'Gemini', rgb: '122, 162, 255', hex: '#7aa2ff' },
  other: { label: 'Local / Other', rgb: '176, 140, 255', hex: '#b08cff' },
};

const GITHUB_COLORS = ['#161b22', '#0e4429', '#006d32', '#26a641', '#39d353'];
const BLUE_COLORS = ['#161b22', '#1d3154', '#2c528c', '#467ad1', '#6ea0ff'];
const AGENT_ALPHAS = [0, 0.28, 0.52, 0.78, 1];

export function getCellColor(
  day: YearInReviewDay,
  level: 0 | 1 | 2 | 3 | 4,
  lens: ColorLens
): string {
  if (level === 0) return '#161b22';
  if (lens === 'github') return GITHUB_COLORS[level];
  if (lens === 'blue') return BLUE_COLORS[level];
  const provider = day.dominantProvider || 'other';
  const alpha = AGENT_ALPHAS[level];
  return `rgba(${PROVIDER_META[provider].rgb}, ${alpha})`;
}

export const ActivityGridCard: React.FC<ActivityGridCardProps> = ({ report }) => {
  const [lens, setLens] = useState<ColorLens>('agent');
  const [metric, setMetric] = useState<GridMetric>('all');
  const [hovered, setHovered] = useState<{ day: YearInReviewDay; x: number; y: number } | null>(null);

  const { weeks, monthLabels } = report.activityGrid;
  const totalActions = report.summary.totalSessions + report.summary.totalPrompts + report.summary.totalToolCalls;

  const monthByWeek = useMemo(() => {
    const map = new Map<number, string>();
    for (const m of monthLabels) map.set(m.weekIndex, m.label);
    return map;
  }, [monthLabels]);

  const metricThresholds = useMemo(() => {
    const values = weeks
      .flat()
      .filter((d) => !d.isFuture)
      .map((d) => (metric === 'sessions' ? d.sessions : metric === 'prompts' ? d.prompts : d.totalActions))
      .filter((v) => v > 0)
      .sort((a, b) => a - b);
    const q = (p: number) =>
      values.length === 0 ? 1 : values[Math.min(values.length - 1, Math.floor(values.length * p))];
    return { t1: q(0.25), t2: q(0.5), t3: q(0.8) };
  }, [weeks, metric]);

  const levelFor = (day: YearInReviewDay): 0 | 1 | 2 | 3 | 4 => {
    if (day.isFuture) return 0;
    if (metric === 'all') return day.level;
    const val = metric === 'sessions' ? day.sessions : day.prompts;
    if (val <= 0) return 0;
    if (val >= metricThresholds.t3) return 4;
    if (val >= metricThresholds.t2) return 3;
    if (val >= metricThresholds.t1) return 2;
    return 1;
  };

  const headline =
    metric === 'sessions'
      ? `${report.summary.totalSessions.toLocaleString()} agent sessions`
      : metric === 'prompts'
        ? `${report.summary.totalPrompts.toLocaleString()} prompts sent`
        : `${totalActions.toLocaleString()} agent actions across ${report.summary.totalSessions.toLocaleString()} sessions`;

  return (
    <section className="rounded-xl border border-nim bg-nim-secondary p-4">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div>
          <div className="text-[15px] font-medium text-nim">
            {headline} <span className="text-nim-muted font-normal">in {report.rangeLabel}</span>
          </div>
          <div className="text-xs text-nim-muted mt-0.5">
            {lens === 'agent'
              ? 'Each day is colored by your dominant agent so you can see how your provider mix evolved over time.'
              : 'Classic contribution intensity across all workspaces and providers.'}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-md border border-nim bg-nim p-0.5 text-[11px]">
            {([
              ['all', 'All Activity'],
              ['sessions', 'Sessions'],
              ['prompts', 'Prompts'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setMetric(key)}
                className={`px-2.5 py-1 rounded transition-colors ${
                  metric === key
                    ? 'bg-nim-secondary text-nim font-medium shadow-sm'
                    : 'text-nim-muted hover:text-nim'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="inline-flex rounded-md border border-nim bg-nim p-0.5 text-[11px]">
            {([
              ['agent', 'By Agent'],
              ['github', 'GitHub Green'],
              ['blue', 'Nimbalyst Blue'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setLens(key)}
                className={`px-2.5 py-1 rounded transition-colors ${
                  lens === key
                    ? 'bg-nim-secondary text-nim font-medium shadow-sm'
                    : 'text-nim-muted hover:text-nim'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* GitHub-style dark bordered contribution frame */}
      <div
        className="rounded-lg border p-4 overflow-x-auto"
        style={{ background: '#0d1117', borderColor: '#30363d' }}
      >
        <div
          className="grid items-center gap-y-1.5 gap-x-2"
          style={{
            gridTemplateColumns: '32px 1fr',
            minWidth: `${Math.max(720, weeks.length * 14 + 44)}px`,
          }}
        >
          {/* Month labels row */}
          <div
            className="col-start-2 grid gap-[3px] text-[11px] select-none"
            style={{
              gridTemplateColumns: `repeat(${weeks.length}, 12px)`,
              color: '#c9d1d9',
            }}
          >
            {weeks.map((_, idx) => (
              <span key={idx} className="whitespace-nowrap overflow-visible">
                {monthByWeek.get(idx) || ''}
              </span>
            ))}
          </div>

          {/* Weekday labels */}
          <div
            className="col-start-1 grid gap-[3px] text-[11px] leading-[12px] select-none"
            style={{
              gridTemplateRows: 'repeat(7, 12px)',
              color: '#c9d1d9',
            }}
          >
            <span />
            <span>Mon</span>
            <span />
            <span>Wed</span>
            <span />
            <span>Fri</span>
            <span />
          </div>

          {/* Squares grid */}
          <div
            className="col-start-2 grid gap-[3px]"
            style={{ gridTemplateColumns: `repeat(${weeks.length}, 12px)` }}
          >
            {weeks.map((week, wIdx) => (
              <div
                key={wIdx}
                className="grid gap-[3px]"
                style={{ gridTemplateRows: 'repeat(7, 12px)' }}
              >
                {week.map((day) => {
                  const lvl = levelFor(day);
                  const bg = getCellColor(day, lvl, lens);
                  return (
                    <div
                      key={day.date}
                      style={{
                        width: 12,
                        height: 12,
                        borderRadius: 2.5,
                        background: bg,
                        visibility: day.isFuture ? 'hidden' : 'visible',
                        outline: '1px solid rgba(255,255,255,0.04)',
                        outlineOffset: -1,
                      }}
                      className="cursor-pointer transition-transform hover:scale-110 hover:outline-white/70"
                      onMouseEnter={(e) => setHovered({ day, x: e.clientX, y: e.clientY })}
                      onMouseMove={(e) => setHovered({ day, x: e.clientX, y: e.clientY })}
                      onMouseLeave={() => setHovered(null)}
                    />
                  );
                })}
              </div>
            ))}
          </div>
        </div>

        {/* Footer inside GitHub frame */}
        <div
          className="flex flex-wrap items-center justify-between gap-2 mt-3 pl-10 text-[11px]"
          style={{ color: '#8b949e' }}
        >
          <span>
            {report.summary.activeDays} active days · {report.summary.longestStreakDays}-day best streak
            {report.summary.crossAgentDays > 0
              ? ` · ${report.summary.crossAgentDays} multi-agent days`
              : ''}
          </span>

          {lens === 'agent' ? (
            <span className="inline-flex items-center gap-3">
              {(['claude', 'codex', 'gemini', 'other'] as AgentProviderKey[]).map((key) => (
                <span key={key} className="inline-flex items-center gap-1.5">
                  <i
                    style={{
                      width: 10,
                      height: 10,
                      borderRadius: 2,
                      background: PROVIDER_META[key].hex,
                      display: 'inline-block',
                    }}
                  />
                  {PROVIDER_META[key].label}
                </span>
              ))}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1">
              Less
              {(lens === 'github' ? GITHUB_COLORS : BLUE_COLORS).map((c, idx) => (
                <i
                  key={idx}
                  style={{
                    width: 11,
                    height: 11,
                    borderRadius: 2.5,
                    background: c,
                    display: 'inline-block',
                  }}
                />
              ))}
              More
            </span>
          )}
        </div>
      </div>

      {/* Floating hover tooltip */}
      {hovered && (
        <div
          className="fixed z-50 pointer-events-none rounded-md border px-2.5 py-1.5 text-[11px] shadow-xl"
          style={{
            left: Math.min(window.innerWidth - 290, hovered.x + 12),
            top: Math.max(12, hovered.y - 68),
            background: '#24292f',
            borderColor: '#444c56',
            color: '#f0f6fc',
          }}
        >
          <div className="font-semibold">
            {hovered.day.totalActions === 0
              ? `No agent activity on ${hovered.day.date}`
              : `${hovered.day.totalActions.toLocaleString()} actions on ${hovered.day.date}`}
          </div>
          {hovered.day.totalActions > 0 && (
            <div className="text-[10px] mt-0.5" style={{ color: '#9ba3ad' }}>
              {hovered.day.sessions} sessions · {hovered.day.prompts} prompts ·{' '}
              {hovered.day.toolCalls.toLocaleString()} tool calls
              {hovered.day.dominantProvider
                ? ` · Top: ${PROVIDER_META[hovered.day.dominantProvider].label}`
                : ''}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
