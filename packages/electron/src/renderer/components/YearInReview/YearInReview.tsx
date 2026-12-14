import React, { useCallback, useEffect, useState } from 'react';
import type {
  AgentProviderKey,
  YearInReviewRange,
  YearInReviewReport,
} from '../../../shared/yearInReview';
import { ActivityGridCard } from './ActivityGridCard';
import { CalmCurveCard } from './CalmCurveCard';
import { GifStudio } from './GifStudio';

interface YearInReviewProps {
  onClose?: () => void;
}

const PROVIDER_COLORS: Record<AgentProviderKey, string> = {
  claude: '#e89263',
  codex: '#4fd1a5',
  gemini: '#7aa2ff',
  other: '#b08cff',
};

function formatTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function buildMarkdownReport(report: YearInReviewReport): string {
  const lines: string[] = [
    `# Nimbalyst Year in Review (${report.rangeLabel})`,
    '',
    `> Generated locally from ${report.summary.workspaceCount} workspaces (${report.rangeStartDate} to ${report.rangeEndDate}).`,
    '',
    `## Archetype: ${report.archetype.title} (Level ${report.archetype.level})`,
    '',
    report.archetype.subtitle,
    '',
    '## Headline Stats',
    '',
    `- **Sessions:** ${report.summary.totalSessions.toLocaleString()}`,
    `- **Prompts:** ${report.summary.totalPrompts.toLocaleString()}`,
    `- **Tool Calls:** ${report.summary.totalToolCalls.toLocaleString()}`,
    `- **Active Days:** ${report.summary.activeDays}`,
    `- **Longest Streak:** ${report.summary.longestStreakDays} days`,
    `- **Total Tokens:** ${formatTokens(report.summary.totalTokens)}`,
    '',
    '## Cross-Agent Mix',
    '',
    ...report.providers.map(
      (p) => `- **${p.label}:** ${p.sharePct}% (${p.sessions.toLocaleString()} sessions, ${p.prompts.toLocaleString()} prompts)`
    ),
    '',
    '## The Calmer Curve',
    '',
    `- **Total Profanity Hits:** ${report.profanity.totalProfanity} across ${report.profanity.totalPrompts.toLocaleString()} prompts`,
    `- **Polite Prompts:** ${report.profanity.totalPolite.toLocaleString()}`,
    `- **H2 vs H1 Shift:** ${
      report.profanity.halfYearChangePct !== null ? `${report.profanity.halfYearChangePct}%` : 'N/A'
    }`,
    '',
    '## Achievements Unlocked',
    '',
    ...report.achievements
      .filter((a) => a.unlocked)
      .map((a) => `- **${a.name}**: ${a.description} (${a.detail})`),
    '',
  ];
  return lines.join('\n');
}

export const YearInReview: React.FC<YearInReviewProps> = () => {
  const [range, setRange] = useState<YearInReviewRange>('rolling-12m');
  const [activeTab, setActiveTab] = useState<'report' | 'studio'>('report');
  const [report, setReport] = useState<YearInReviewReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadReport = useCallback(async (selectedRange: YearInReviewRange, forceRefresh = false) => {
    setLoading(true);
    setError(null);
    try {
      const data: YearInReviewReport = await window.electronAPI.invoke('year-in-review:get-report', {
        range: selectedRange,
        timezoneOffsetMinutes: new Date().getTimezoneOffset(),
        forceRefresh,
      });
      setReport(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadReport(range);
  }, [range, loadReport]);

  const handleExportMarkdown = async () => {
    if (!report) return;
    await window.electronAPI.invoke('year-in-review:export-markdown', {
      content: buildMarkdownReport(report),
      defaultFileName: `nimbalyst-year-in-review-${String(report.range).replace(/[^a-z0-9-]/gi, '')}.md`,
    });
  };

  const xpProgressPct = report
    ? Math.min(100, Math.round((report.archetype.xp / Math.max(1, report.archetype.nextLevelXp)) * 100))
    : 0;

  return (
    <div className="flex flex-col h-full bg-nim text-nim overflow-hidden">
      {/* Top Bar */}
      <header className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 border-b border-nim bg-nim-secondary">
        <div className="flex items-center gap-2.5">
          <div
            className="w-6 h-6 rounded-md flex items-center justify-center text-xs font-bold text-white"
            style={{ background: '#6395ff' }}
          >
            N
          </div>
          <span className="font-semibold text-sm">Year in Review</span>
          <select
            aria-label="Report time range"
            value={String(range)}
            onChange={(e) => {
              const val = e.target.value;
              setRange(val === 'rolling-12m' ? 'rolling-12m' : Number(val));
            }}
            className="text-xs rounded-md border border-nim bg-nim text-nim px-2 py-1"
          >
            <option value="rolling-12m">Last 12 Months</option>
            {(report?.availableYears || [new Date().getFullYear()]).map((y) => (
              <option key={y} value={String(y)}>
                {y}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2">
          <div
            className="inline-flex rounded-lg border border-nim bg-nim p-0.5 text-xs"
            role="tablist"
            aria-label="Year in Review views"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'report'}
              onClick={() => setActiveTab('report')}
              className={`px-3 py-1 rounded-md transition-colors ${
                activeTab === 'report'
                  ? 'bg-nim-secondary text-nim font-medium'
                  : 'text-nim-muted hover:text-nim'
              }`}
            >
              Full Private Report
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'studio'}
              onClick={() => setActiveTab('studio')}
              className={`px-3 py-1 rounded-md transition-colors ${
                activeTab === 'studio'
                  ? 'bg-nim-secondary text-nim font-medium'
                  : 'text-nim-muted hover:text-nim'
              }`}
            >
              X / Social GIF Studio
            </button>
          </div>

          <button
            type="button"
            onClick={() => loadReport(range, true)}
            className="px-2.5 py-1.5 rounded-md border border-nim bg-nim text-xs text-nim-muted hover:text-nim"
          >
            Refresh
          </button>
        </div>
      </header>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto p-5 scrollbar-nim">
        {loading && (
          <div className="h-64 flex items-center justify-center text-sm text-nim-muted">
            Analyzing your local agent history...
          </div>
        )}

        {!loading && error && (
          <div className="max-w-xl mx-auto mt-10 rounded-xl border border-nim bg-nim-secondary p-5 text-sm">
            <div className="font-semibold mb-1">Could not build Year in Review</div>
            <div className="text-nim-muted text-xs">{error}</div>
          </div>
        )}

        {!loading && !error && report && activeTab === 'studio' && (
          <div className="max-w-[1160px] mx-auto">
            <GifStudio report={report} onExportMarkdown={handleExportMarkdown} />
          </div>
        )}

        {!loading && !error && report && activeTab === 'report' && (
          <div className="max-w-[1160px] mx-auto space-y-4">
            {/* Hero Archetype Banner */}
            <section className="rounded-xl border border-nim bg-nim-secondary p-6 grid grid-cols-1 lg:grid-cols-[1.35fr_1fr] gap-5 items-center">
              <div>
                <div
                  className="font-mono text-[10px] uppercase tracking-widest font-semibold mb-1.5"
                  style={{ color: '#6395ff' }}
                >
                  {report.rangeLabel} Agent Archetype
                </div>
                <h1 className="text-2xl font-bold tracking-tight text-nim mb-2">
                  {report.archetype.title}
                </h1>
                <p className="text-xs text-nim-muted max-w-xl mb-4 leading-relaxed">
                  {report.archetype.subtitle}
                </p>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex items-center gap-2 rounded-md border border-nim bg-nim px-2.5 py-1.5">
                    <span className="font-mono text-xs font-bold" style={{ color: '#6395ff' }}>
                      LVL {report.archetype.level}
                    </span>
                    <div className="w-24 h-1.5 rounded-full bg-nim-secondary overflow-hidden">
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `${xpProgressPct}%`,
                          background: 'linear-gradient(90deg, #6395ff, #4fd1a5)',
                        }}
                      />
                    </div>
                    <span className="font-mono text-[11px] text-nim-muted">
                      {report.archetype.xp.toLocaleString()} XP
                    </span>
                  </div>

                  {report.archetype.badges.map((b) => (
                    <span
                      key={b}
                      className="font-mono text-[11px] px-2.5 py-1 rounded-full border border-nim bg-nim text-nim-muted"
                    >
                      {b}
                    </span>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                {[
                  {
                    label: 'Agent Sessions',
                    value: report.summary.totalSessions.toLocaleString(),
                    sub: `${report.summary.workspaceCount} workspaces`,
                  },
                  {
                    label: 'Tool Calls',
                    value: report.summary.totalToolCalls.toLocaleString(),
                    sub:
                      report.summary.toolSuccessRate !== null
                        ? `${report.summary.toolSuccessRate}% success`
                        : `${report.summary.totalPrompts.toLocaleString()} prompts`,
                  },
                  {
                    label: 'Longest Streak',
                    value: `${report.summary.longestStreakDays} days`,
                    sub:
                      report.summary.longestStreakStart && report.summary.longestStreakEnd
                        ? `${report.summary.longestStreakStart} to ${report.summary.longestStreakEnd}`
                        : 'Start a streak today',
                  },
                  {
                    label: 'Tokens Processed',
                    value: formatTokens(report.summary.totalTokens),
                    sub: `${report.summary.providerCount} providers active`,
                  },
                ].map((kpi) => (
                  <div key={kpi.label} className="rounded-lg border border-nim bg-nim p-3">
                    <div className="text-[11px] text-nim-muted">{kpi.label}</div>
                    <div className="text-xl font-bold tabular-nums mt-0.5">{kpi.value}</div>
                    <div className="text-[11px] text-nim-muted mt-0.5 truncate">{kpi.sub}</div>
                  </div>
                ))}
              </div>
            </section>

            {/* GitHub-Style Activity Grid (default: colored by agent) */}
            <ActivityGridCard report={report} />

            {/* Calmer Curve + Cross-Agent Mix */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
              <div className="lg:col-span-7">
                <CalmCurveCard profanity={report.profanity} />
              </div>

              <section className="lg:col-span-5 rounded-xl border border-nim bg-nim-secondary p-4 flex flex-col justify-between">
                <div>
                  <div className="flex items-start justify-between gap-2 mb-3">
                    <div>
                      <h3 className="text-[15px] font-semibold text-nim">Cross-Agent Mix</h3>
                      <p className="text-xs text-nim-muted mt-0.5">
                        All providers unified in one timeline
                      </p>
                    </div>
                    <span className="font-mono text-[10px] px-2 py-0.5 rounded-full border border-nim text-nim-muted">
                      {report.providers.length} Providers
                    </span>
                  </div>

                  {report.providers.length > 0 ? (
                    <>
                      <div className="h-3.5 rounded-md overflow-hidden flex gap-0.5 mb-3">
                        {report.providers.map((p) => (
                          <div
                            key={p.key}
                            title={`${p.label}: ${p.sharePct}%`}
                            style={{
                              width: `${Math.max(4, p.sharePct)}%`,
                              background: PROVIDER_COLORS[p.key],
                            }}
                          />
                        ))}
                      </div>

                      <div className="space-y-2">
                        {report.providers.map((p) => (
                          <div
                            key={p.key}
                            className="grid items-center gap-2.5 px-2.5 py-2 rounded-lg border border-nim bg-nim text-xs"
                            style={{ gridTemplateColumns: '10px 1fr auto auto' }}
                          >
                            <span
                              className="w-2.5 h-2.5 rounded-sm"
                              style={{ background: PROVIDER_COLORS[p.key] }}
                            />
                            <div className="min-w-0">
                              <div className="font-medium truncate">{p.label}</div>
                              <div className="text-[10px] text-nim-muted truncate">
                                {p.models.slice(0, 2).join(' · ') || 'Default'}
                              </div>
                            </div>
                            <span className="font-mono tabular-nums">{p.sharePct}%</span>
                            <span className="font-mono text-nim-muted tabular-nums whitespace-nowrap">
                              {p.sessions.toLocaleString()} sess
                            </span>
                          </div>
                        ))}
                      </div>
                    </>
                  ) : (
                    <div className="text-xs text-nim-muted py-8 text-center">
                      No sessions found in this period.
                    </div>
                  )}
                </div>

                <div className="mt-3 rounded-lg border border-nim bg-nim p-2.5 text-xs">
                  <div className="text-[10px] uppercase tracking-wider text-nim-muted">
                    Rhythm &amp; Handoffs
                  </div>
                  <div className="font-medium mt-0.5">
                    {report.summary.crossAgentDays} multi-agent days · Busiest:{' '}
                    {report.summary.busiestMonth || 'N/A'}
                  </div>
                  <div className="text-[11px] text-nim-muted mt-0.5">
                    Favorite day: {report.summary.favoriteDayOfWeek || 'N/A'}
                    {report.summary.busiestDay
                      ? ` · Peak day: ${report.summary.busiestDay.date} (${report.summary.busiestDay.actions.toLocaleString()} actions)`
                      : ''}
                  </div>
                </div>
              </section>
            </div>

            {/* Model Scoreboard + Tool Categories */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
              <section className="lg:col-span-7 rounded-xl border border-nim bg-nim-secondary p-4">
                <div className="mb-3">
                  <h3 className="text-[15px] font-semibold text-nim">Model Scoreboard</h3>
                  <p className="text-xs text-nim-muted mt-0.5">
                    Sessions, average prompts per session, and token volume by model
                  </p>
                </div>

                {report.modelScoreboard.length > 0 ? (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs border-collapse">
                      <thead>
                        <tr className="border-b border-nim text-[10px] uppercase tracking-wider text-nim-muted">
                          <th className="text-left py-2 pr-2 font-semibold">Model</th>
                          <th className="text-right py-2 px-2 font-semibold">Sessions</th>
                          <th className="text-right py-2 px-2 font-semibold">Prompts / Sess</th>
                          <th className="text-right py-2 pl-2 font-semibold">Tokens</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.modelScoreboard.map((row) => (
                          <tr
                            key={`${row.provider}-${row.model}`}
                            className="border-b border-nim/50 last:border-none"
                          >
                            <td className="py-2 pr-2 font-medium">
                              <span
                                className="inline-block w-2 h-2 rounded-full mr-2"
                                style={{ background: PROVIDER_COLORS[row.provider] }}
                              />
                              {row.model}
                            </td>
                            <td className="py-2 px-2 text-right font-mono tabular-nums">
                              {row.sessions.toLocaleString()}
                            </td>
                            <td className="py-2 px-2 text-right font-mono tabular-nums text-nim-muted">
                              {row.avgPromptsPerSession}
                            </td>
                            <td className="py-2 pl-2 text-right font-mono tabular-nums">
                              {formatTokens(row.totalTokens)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="text-xs text-nim-muted py-6 text-center">No model data yet.</div>
                )}
              </section>

              <section className="lg:col-span-5 rounded-xl border border-nim bg-nim-secondary p-4">
                <div className="flex items-start justify-between gap-2 mb-3">
                  <div>
                    <h3 className="text-[15px] font-semibold text-nim">
                      {report.summary.totalToolCalls.toLocaleString()} Tool Calls
                    </h3>
                    <p className="text-xs text-nim-muted mt-0.5">
                      Breakdown across built-in and MCP tools
                    </p>
                  </div>
                  {report.summary.toolSuccessRate !== null && (
                    <span className="font-mono text-[10px] px-2 py-0.5 rounded-full border border-nim text-nim-muted">
                      {report.summary.toolSuccessRate}% success
                    </span>
                  )}
                </div>

                {report.toolCategories.length > 0 ? (
                  <div className="space-y-2.5">
                    {report.toolCategories.slice(0, 6).map((cat) => (
                      <div key={cat.category}>
                        <div className="flex justify-between text-xs mb-1">
                          <span>{cat.category}</span>
                          <span className="font-mono text-nim-muted tabular-nums">
                            {cat.count.toLocaleString()} ({cat.sharePct}%)
                          </span>
                        </div>
                        <div className="h-1.5 rounded-full bg-nim overflow-hidden">
                          <div
                            className="h-full rounded-full"
                            style={{
                              width: `${Math.max(4, cat.sharePct)}%`,
                              background: '#6395ff',
                            }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="text-xs text-nim-muted py-6 text-center">
                    No tool usage counters recorded in this period yet.
                  </div>
                )}
              </section>
            </div>

            {/* Achievements Shelf */}
            <section className="rounded-xl border border-nim bg-nim-secondary p-4">
              <div className="flex items-center justify-between mb-3">
                <div>
                  <h3 className="text-[15px] font-semibold text-nim">
                    Achievements ({report.achievements.filter((a) => a.unlocked).length} of{' '}
                    {report.achievements.length} unlocked)
                  </h3>
                  <p className="text-xs text-nim-muted mt-0.5">
                    Milestones computed from your local history
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab('studio')}
                  className="px-3 py-1.5 rounded-md text-xs font-medium text-white"
                  style={{ background: '#4a78e8' }}
                >
                  Open X GIF Studio
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                {report.achievements.map((ach) => (
                  <div
                    key={ach.id}
                    className={`rounded-lg border p-3 ${
                      ach.unlocked ? 'border-nim bg-nim' : 'border-nim/50 bg-nim/40 opacity-55'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <span className="text-xs font-semibold">{ach.name}</span>
                      <span
                        className="font-mono text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded border border-nim"
                        style={{
                          color: ach.unlocked
                            ? ach.tier === 'epic'
                              ? '#e89263'
                              : ach.tier === 'rare'
                                ? '#6395ff'
                                : '#4fd1a5'
                            : undefined,
                        }}
                      >
                        {ach.unlocked ? ach.tier : 'locked'}
                      </span>
                    </div>
                    <p className="text-[11px] text-nim-muted leading-snug">{ach.description}</p>
                    <div className="font-mono text-[10px] text-nim-muted mt-1.5">{ach.detail}</div>
                  </div>
                ))}
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  );
};
