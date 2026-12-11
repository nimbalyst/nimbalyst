// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  YearInReviewService,
  extractUserPromptText,
  normalizeModelName,
  normalizeProvider,
  scanPromptTone,
  stripCodeFromPrompt,
} from '../YearInReviewService';
import type { AppDatabase } from '../../database/PGLiteDatabaseWorker';

function createMockDb(tables: {
  sessions: any[];
  messages: any[];
  tools?: any[];
}): AppDatabase {
  return {
    query: async (sql: string, params?: any[]) => {
      if (sql.includes('FROM ai_sessions')) {
        return { rows: tables.sessions };
      }
      if (sql.includes('FROM ai_agent_messages')) {
        const lastId = Number(params?.[2] ?? 0);
        const rows = tables.messages
          .map((m, idx) => ({ id: m.id ?? idx + 1, ...m }))
          .filter((m) => m.id > lastId);
        return { rows };
      }
      if (sql.includes('FROM tool_usage_counters')) {
        return { rows: tables.tools ?? [] };
      }
      return { rows: [] };
    },
  } as unknown as AppDatabase;
}

describe('YearInReviewService', () => {
  it('normalizes provider keys across Claude, Codex, Gemini, and local/other', () => {
    expect(normalizeProvider('claude-code', 'claude-opus-4-6')).toBe('claude');
    expect(normalizeProvider('openai-codex', 'gpt-5.3')).toBe('codex');
    expect(normalizeProvider('google', 'gemini-4')).toBe('gemini');
    expect(normalizeProvider('custom', 'o4-mini')).toBe('codex');
    expect(normalizeProvider('ollama', 'qwen2.5-coder')).toBe('other');
  });

  it('extracts user prompt text from full and truncated Claude Code JSON envelopes without leaking systemPrompt', () => {
    const truncatedEnvelope =
      '{"prompt":"why is the \\"thoughts\\" page broken?","options":{"model":"claude-opus-5-5","systemPrompt":"never say fuck or damn or thanks';
    expect(extractUserPromptText(truncatedEnvelope)).toBe('why is the "thoughts" page broken?');
    expect(scanPromptTone(extractUserPromptText(truncatedEnvelope)).profanityTotal).toBe(0);

    expect(extractUserPromptText('plain codex prompt')).toBe('plain codex prompt');
    expect(normalizeModelName('codex', 'openai-codex:gpt-5.6-sol')).toBe('gpt-5.6-sol');
    expect(normalizeModelName('claude', 'claude-code:opus')).toBe('opus');
  });

  it('strips fenced and inline code before scanning profanity and politeness', () => {
    const prompt = [
      'Please fix this bug.',
      '```ts',
      'const wtf = "damn bullshit";',
      '```',
      'Also check `fuck_legacy_flag` and https://example.com/wtf/path',
      'Thanks!',
    ].join('\n');

    expect(stripCodeFromPrompt(prompt)).not.toContain('bullshit');
    const tone = scanPromptTone(prompt);
    expect(tone.profanityTotal).toBe(0);
    expect(tone.politeCount).toBe(2);
  });

  it('aggregates cross-agent sessions, dominant provider per day, streaks, profanity drop, and tools across PGLite and SQLite row shapes', async () => {
    const fixedNow = new Date('2026-12-07T18:00:00Z').getTime();

    // Mix PGLite (Date + object metadata + boolean hidden) and SQLite (ISO string + JSON string + int hidden)
    const sessions = [
      // Jan: Claude heavy
      {
        id: 's1',
        workspace_id: 'ws-alpha',
        provider: 'claude-code',
        model: 'claude-opus-4-6',
        title: 'Webpack migration',
        metadata: { tokenUsage: { inputTokens: 10000, outputTokens: 5000, totalTokens: 15000 } },
        created_at: new Date('2026-01-10T15:00:00Z'),
        updated_at: new Date('2026-01-10T16:00:00Z'),
        last_activity: new Date('2026-01-10T16:00:00Z'),
      },
      // Jun: Codex shift (SQLite string metadata & ISO date)
      {
        id: 's2',
        workspace_id: 'ws-beta',
        provider: 'codex',
        model: 'gpt-5.3',
        title: 'Refactor auth',
        metadata: JSON.stringify({ tokenUsage: { inputTokens: 8000, outputTokens: 4000 } }),
        created_at: '2026-06-15T14:00:00Z',
        updated_at: '2026-06-15T14:30:00Z',
        last_activity: '2026-06-15T14:30:00Z',
      },
      // Nov: Gemini shift + multi-day streak with Claude
      {
        id: 's3',
        workspace_id: 'ws-alpha',
        provider: 'gemini',
        model: 'gemini-4',
        title: 'Repo sweep',
        metadata: { tokenUsage: { totalTokens: 20000 } },
        created_at: '2026-11-10T22:00:00Z',
        updated_at: '2026-11-10T23:00:00Z',
        last_activity: '2026-11-10T23:00:00Z',
      },
      {
        id: 's4',
        workspace_id: 'ws-alpha',
        provider: 'gemini',
        model: 'gemini-4',
        title: 'Follow-up sweep',
        metadata: {},
        created_at: '2026-11-11T22:00:00Z',
        updated_at: '2026-11-11T22:30:00Z',
        last_activity: '2026-11-11T22:30:00Z',
      },
      {
        id: 's5',
        workspace_id: 'ws-alpha',
        provider: 'claude-code',
        model: 'claude-sonnet-4-6',
        title: 'Tag team day',
        metadata: {},
        created_at: '2026-11-11T23:00:00Z',
        updated_at: '2026-11-11T23:30:00Z',
        last_activity: '2026-11-11T23:30:00Z',
      },
    ];

    // 12 prompts in H1 (lots of profanity) and 12 prompts in H2 (clean + polite)
    const messages: any[] = [];
    for (let i = 0; i < 12; i++) {
      messages.push({
        session_id: 's1',
        content: i < 6 ? 'wtf why is this damn build broken again' : 'check the logs',
        created_at: new Date(`2026-01-${String(10 + (i % 2)).padStart(2, '0')}T15:${String(i).padStart(2, '0')}:00Z`),
        hidden: false,
      });
    }
    // Hidden message should be ignored
    messages.push({
      session_id: 's1',
      content: 'fuck fuck fuck',
      created_at: '2026-01-10T15:59:00Z',
      hidden: 1,
    });
    for (let i = 0; i < 12; i++) {
      messages.push({
        session_id: 's3',
        content: i === 0 ? 'damn typo, thanks for catching it' : 'looks awesome, thank you',
        created_at: `2026-11-10T22:${String(i).padStart(2, '0')}:00Z`,
        hidden: 0,
      });
    }

    const tools = [
      { tool_name: 'Read', mcp_server: null, provider: 'claude-code', project_path: '/repo', day: '2026-01-10', count: 40, error_count: 1 },
      { tool_name: 'Edit', mcp_server: null, provider: 'codex', project_path: '/repo', day: '2026-06-15', count: 25, error_count: 0 },
      { tool_name: 'mcp__nimbalyst__search', mcp_server: 'nimbalyst', provider: 'gemini', project_path: '/repo', day: '2026-11-10', count: 15, error_count: 1 },
    ];

    const service = new YearInReviewService(createMockDb({ sessions, messages, tools }), () => fixedNow);
    const report = await service.getReport({ range: 2026, timezoneOffsetMinutes: 0 });

    expect(report.summary.totalSessions).toBe(5);
    expect(report.summary.totalPrompts).toBe(24);
    expect(report.summary.totalToolCalls).toBe(80);
    expect(report.summary.toolSuccessRate).toBe(97.5);
    expect(report.summary.totalTokens).toBe(47000);
    expect(report.summary.workspaceCount).toBe(2);
    expect(report.summary.providerCount).toBe(3);
    expect(report.summary.longestStreakDays).toBe(2);
    expect(report.summary.crossAgentDays).toBe(1);

    // Dominant provider on specific days reflects the agent shift over the year
    const flatDays = report.activityGrid.weeks.flat();
    const jan10 = flatDays.find((d) => d.date === '2026-01-10');
    const jun15 = flatDays.find((d) => d.date === '2026-06-15');
    const nov10 = flatDays.find((d) => d.date === '2026-11-10');

    expect(jan10?.dominantProvider).toBe('claude');
    expect(jun15?.dominantProvider).toBe('codex');
    expect(nov10?.dominantProvider).toBe('gemini');

    // Profanity dropped sharply H1 -> H2 (12 hits in 12 prompts -> 1 hit in 12 prompts = -91.7%)
    expect(report.profanity.totalProfanity).toBe(13);
    expect(report.profanity.halfYearChangePct).toBeLessThan(-80);
    expect(report.profanity.spiciestDay?.date).toBe('2026-01-10');

    // Achievements
    const modelAgnostic = report.achievements.find((a) => a.id === 'model-agnostic');
    const zenMaster = report.achievements.find((a) => a.id === 'zen-master');
    expect(modelAgnostic?.unlocked).toBe(true);
    expect(zenMaster?.unlocked).toBe(true);
  });
});
