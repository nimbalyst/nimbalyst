/**
 * Year in Review Service
 *
 * Computes a local, cross-agent annual (or rolling 12-month) report from
 * ai_sessions, ai_agent_messages, and tool_usage_counters.
 *
 * Dual-backend safe (PGLite + better-sqlite3):
 * - Selects raw columns without dialect-specific JSON casts or date functions.
 * - Parses timestamps with toMillis() and JSON defensively in JS.
 */

import type { AppDatabase } from '../database/PGLiteDatabaseWorker';
import { toMillis } from '../utils/timestampUtils';
import type {
  AgentProviderKey,
  YearInReviewAchievement,
  YearInReviewArchetype,
  YearInReviewDay,
  YearInReviewModelRow,
  YearInReviewProfanityMonth,
  YearInReviewProviderSummary,
  YearInReviewRange,
  YearInReviewReport,
  YearInReviewRequest,
  YearInReviewToolCategory,
} from '../../shared/yearInReview';

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const PROVIDER_LABELS: Record<AgentProviderKey, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini',
  other: 'Local / Other',
};

const PROFANITY_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'f***', regex: /\b(fuck(?:ing|ed|er|s)?|fck|f\*+k)\b/gi },
  { label: 's***', regex: /\b(shit(?:ty|ting|s)?|bullshit)\b/gi },
  { label: 'wtf', regex: /\b(wtf|wth)\b/gi },
  { label: 'damn', regex: /\b(damn(?:it|ed)?|goddamn)\b/gi },
  { label: 'hell', regex: /\b(what the hell|hell no|the hell)\b/gi },
  { label: 'crap', regex: /\b(crap(?:py)?)\b/gi },
  { label: 'bs', regex: /\b(bs)\b/gi },
  { label: 'ass', regex: /\b(dumbass|jackass|asshole|pissed)\b/gi },
];

const POLITE_REGEX = /\b(thanks|thank you|thx|ty|please|appreciate it|awesome|great job|nice work)\b/gi;

export function normalizeProvider(provider?: string | null, model?: string | null): AgentProviderKey {
  const p = (provider || '').toLowerCase();
  const m = (model || '').toLowerCase();

  if (p.includes('claude') || p.includes('anthropic') || m.includes('claude') || m.includes('opus') || m.includes('sonnet') || m.includes('haiku')) {
    return 'claude';
  }
  if (p.includes('codex') || p.includes('openai') || m.includes('gpt-') || m.includes('codex') || /\bo[134](?:-|$)/.test(m)) {
    return 'codex';
  }
  if (p.includes('gemini') || p.includes('google') || m.includes('gemini')) {
    return 'gemini';
  }
  return 'other';
}

export function normalizeModelName(provider: AgentProviderKey, rawModel?: string | null): string {
  if (!rawModel || !String(rawModel).trim()) return PROVIDER_LABELS[provider];
  const trimmed = String(rawModel).trim();
  // Strip redundant provider prefixes like "claude-code:opus" or "openai-codex:gpt-5.6-sol"
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0 && colonIdx < trimmed.length - 1) {
    const prefix = trimmed.slice(0, colonIdx).toLowerCase();
    if (
      prefix.includes('claude') ||
      prefix.includes('codex') ||
      prefix.includes('openai') ||
      prefix.includes('gemini') ||
      prefix.includes('antigravity') ||
      prefix.includes('opencode')
    ) {
      return trimmed.slice(colonIdx + 1);
    }
  }
  return trimmed;
}

/**
 * Extract the user's actual typed prompt text from an ai_agent_messages.content
 * string. Claude Code stores input rows as a JSON envelope:
 * `{"prompt":"...","options":{"systemPrompt":...}}` which can be 8KB+.
 * Even when truncated by SQL `substr(content, 1, 1500)`, this extracts only
 * the `"prompt"` string so systemPrompt text never pollutes tone analysis.
 */
export function extractUserPromptText(rawContent: string): string {
  const trimmed = rawContent.trimStart();
  if (!trimmed.startsWith('{')) return rawContent;

  // Fast path: valid JSON object with a string `prompt` field
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.prompt === 'string') return parsed.prompt;
      if (typeof parsed.text === 'string') return parsed.text;
      if (typeof parsed.content === 'string') return parsed.content;
    }
  } catch {
    // Expected when SQL substr() truncated the trailing options/systemPrompt
  }

  // Streaming string extractor for truncated `{"prompt":"...` envelopes
  const marker = /"prompt"\s*:\s*"/;
  const match = marker.exec(trimmed);
  if (!match) return rawContent;

  let i = match.index + match[0].length;
  let out = '';
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === '\\' && i + 1 < trimmed.length) {
      const next = trimmed[i + 1];
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else if (next === '"' || next === '\\' || next === '/') out += next;
      else out += next;
      i += 2;
      continue;
    }
    if (ch === '"') break;
    out += ch;
    i += 1;
  }
  return out;
}

function parseJsonSafe(raw: unknown): Record<string, any> | null {
  if (!raw) return null;
  if (typeof raw === 'object') return raw as Record<string, any>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function isTruthyDbBool(val: unknown): boolean {
  return val === true || val === 1 || val === '1' || val === 'true';
}

/**
 * Format an epoch ms timestamp into local YYYY-MM-DD using timezoneOffsetMinutes
 * (matching Date.prototype.getTimezoneOffset(): positive west of UTC, e.g. 300 for EST).
 */
export function toLocalDateParts(ms: number, timezoneOffsetMinutes: number): {
  dateKey: string;
  monthKey: string;
  year: number;
  month: number; // 0-11
  day: number;
  dayOfWeek: number; // 0-6
  hour: number; // 0-23
} {
  const shifted = new Date(ms - timezoneOffsetMinutes * 60_000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth();
  const day = shifted.getUTCDate();
  const dayOfWeek = shifted.getUTCDay();
  const hour = shifted.getUTCHours();
  const mm = String(month + 1).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return {
    dateKey: `${year}-${mm}-${dd}`,
    monthKey: `${year}-${mm}`,
    year,
    month,
    day,
    dayOfWeek,
    hour,
  };
}

function formatYmdUtc(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Strip fenced code blocks and inline code so code identifiers don't count as profanity. */
export function stripCodeFromPrompt(content: string): string {
  return content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ');
}

export function scanPromptTone(content: string): {
  profanityHits: Array<{ label: string; count: number }>;
  profanityTotal: number;
  politeCount: number;
} {
  const cleaned = stripCodeFromPrompt(content);
  const profanityHits: Array<{ label: string; count: number }> = [];
  let profanityTotal = 0;

  for (const { label, regex } of PROFANITY_PATTERNS) {
    regex.lastIndex = 0;
    const matches = cleaned.match(regex);
    if (matches && matches.length > 0) {
      profanityHits.push({ label, count: matches.length });
      profanityTotal += matches.length;
    }
  }

  POLITE_REGEX.lastIndex = 0;
  const politeMatches = cleaned.match(POLITE_REGEX);
  const politeCount = politeMatches ? politeMatches.length : 0;

  return { profanityHits, profanityTotal, politeCount };
}

function categorizeTool(toolName: string, mcpServer: string | null): string {
  if (mcpServer || toolName.startsWith('mcp__') || toolName.startsWith('mcp_')) {
    return 'MCP Integrations';
  }
  const lower = toolName.toLowerCase();
  if (lower.includes('read') || lower.includes('grep') || lower.includes('glob') || lower.includes('search') || lower.includes('find') || lower.includes('list')) {
    return 'Read / Search';
  }
  if (lower.includes('edit') || lower.includes('write') || lower.includes('patch') || lower.includes('notebook') || lower.includes('replace')) {
    return 'Edit / Write Files';
  }
  if (lower.includes('bash') || lower.includes('shell') || lower.includes('command') || lower.includes('exec') || lower.includes('terminal')) {
    return 'Terminal / Tests';
  }
  if (lower.includes('git') || lower.includes('diff') || lower.includes('commit')) {
    return 'Git & Diffs';
  }
  if (lower.includes('web') || lower.includes('fetch') || lower.includes('browser')) {
    return 'Web & Browser';
  }
  return 'Other Tools';
}

function extractSessionTokens(metadata: Record<string, any> | null): {
  input: number;
  output: number;
  total: number;
} {
  const usage = metadata?.tokenUsage;
  if (!usage || typeof usage !== 'object') return { input: 0, output: 0, total: 0 };
  const input = Number(usage.inputTokens) || 0;
  const output = Number(usage.outputTokens) || 0;
  const total = Number(usage.totalTokens) || input + output;
  return { input, output, total };
}

function computeLevel(xp: number): { level: number; nextLevelXp: number } {
  const level = Math.max(1, Math.floor(Math.sqrt(xp / 45)) + 1);
  const nextLevelXp = level * level * 45;
  return { level, nextLevelXp };
}

function buildArchetype(params: {
  providers: YearInReviewProviderSummary[];
  totalSessions: number;
  totalPrompts: number;
  totalToolCalls: number;
  longestStreakDays: number;
  peakHour: number | null;
  halfYearChangePct: number | null;
  crossAgentDays: number;
}): YearInReviewArchetype {
  const {
    providers,
    totalSessions,
    totalPrompts,
    totalToolCalls,
    longestStreakDays,
    peakHour,
    halfYearChangePct,
    crossAgentDays,
  } = params;

  const xp = totalSessions * 25 + totalPrompts * 4 + totalToolCalls;
  const { level, nextLevelXp } = computeLevel(xp);

  const activeProviders = providers.filter((p) => p.sessions > 0);
  const top = activeProviders[0];
  const badges: string[] = [];

  if (activeProviders.length >= 3) badges.push(`${activeProviders.length} Providers Orchestrated`);
  if (longestStreakDays >= 7) badges.push(`${longestStreakDays}-Day Best Streak`);
  if (peakHour !== null) {
    const endHour = (peakHour + 2) % 24;
    const fmt = (h: number) => `${String(h).padStart(2, '0')}:00`;
    badges.push(`Peak Window: ${fmt(peakHour)} - ${fmt(endHour)}`);
  }

  let title = 'The Builder';
  let subtitle = 'Steady, focused agent-assisted engineering across your local workspaces.';

  if (activeProviders.length >= 3 && top && top.sharePct < 75) {
    title = 'The Polyglot Orchestrator';
    subtitle = `You routed work across ${activeProviders.length} AI providers without locking into one, switching agents on ${crossAgentDays} multi-agent days.`;
  } else if (peakHour !== null && (peakHour >= 21 || peakHour <= 3)) {
    title = 'The Night-Shift Architect';
    subtitle = `Your heaviest shipping happens after dark, with ${totalSessions.toLocaleString()} sessions and ${totalToolCalls.toLocaleString()} tool calls logged.`;
  } else if (longestStreakDays >= 21) {
    title = 'The Marathon Shipper';
    subtitle = `Relentless momentum: a ${longestStreakDays}-day continuous streak across ${totalSessions.toLocaleString()} sessions.`;
  } else if (top?.key === 'claude') {
    title = 'The Claude Architect';
    subtitle = `Claude Code led ${top.sharePct}% of your sessions, anchoring deep planning and multi-file edits.`;
  } else if (top?.key === 'codex') {
    title = 'The Codex Sprinter';
    subtitle = `Codex powered ${top.sharePct}% of your sessions for rapid iteration and implementation.`;
  } else if (top?.key === 'gemini') {
    title = 'The Gemini Explorer';
    subtitle = `Gemini drove ${top.sharePct}% of your sessions across wide-context research and code sweeps.`;
  }

  if (halfYearChangePct !== null && halfYearChangePct <= -25) {
    subtitle += ` Bonus: your prompt profanity fell ${Math.abs(Math.round(halfYearChangePct))}% in the second half.`;
  }

  return { title, subtitle, level, xp, nextLevelXp, badges };
}

export class YearInReviewService {
  constructor(private db: AppDatabase, private nowFn: () => number = () => Date.now()) {}

  private isSQLiteBackend(): boolean {
    const candidate = this.db as AppDatabase & { getEngine?: () => string };
    return candidate.getEngine?.() === 'sqlite';
  }

  async getReport(request: YearInReviewRequest = {}): Promise<YearInReviewReport> {
    const tzOffset = Number.isFinite(request.timezoneOffsetMinutes)
      ? Number(request.timezoneOffsetMinutes)
      : new Date().getTimezoneOffset();
    const nowMs = this.nowFn();
    const nowParts = toLocalDateParts(nowMs, tzOffset);
    const range: YearInReviewRange = request.range ?? 'rolling-12m';
    const isSqlite = this.isSQLiteBackend();

    // Determine date window [rangeStartYmd, rangeEndYmd]
    let rangeStartYmd: string;
    let rangeEndYmd: string;
    let rangeLabel: string;

    if (range === 'rolling-12m') {
      const endUtc = new Date(Date.UTC(nowParts.year, nowParts.month, nowParts.day));
      const startUtc = new Date(endUtc);
      startUtc.setUTCDate(startUtc.getUTCDate() - 364);
      rangeStartYmd = formatYmdUtc(startUtc);
      rangeEndYmd = formatYmdUtc(endUtc);
      rangeLabel = 'Last 12 Months';
    } else {
      rangeStartYmd = `${range}-01-01`;
      rangeEndYmd = `${range}-12-31`;
      rangeLabel = String(range);
    }

    // Pad SQL date bounds by +/- 1 day to absorb any local timezone offset
    const [syBound, smBound, sdBound] = rangeStartYmd.split('-').map(Number);
    const [eyBound, emBound, edBound] = rangeEndYmd.split('-').map(Number);
    const sqlStartDate = new Date(Date.UTC(syBound, smBound - 1, sdBound - 1));
    const sqlEndDate = new Date(Date.UTC(eyBound, emBound - 1, edBound + 2));

    // 1. Load sessions (extract token integers in SQL instead of transferring 40MB+ of metadata JSON)
    const tokenSelect = isSqlite
      ? `json_extract(metadata, '$.tokenUsage.inputTokens') AS input_tokens,
         json_extract(metadata, '$.tokenUsage.outputTokens') AS output_tokens,
         json_extract(metadata, '$.tokenUsage.totalTokens') AS total_tokens,
         json_extract(metadata, '$.tokenUsage.providerCumulativeInputTokens') AS cum_input_tokens,
         json_extract(metadata, '$.tokenUsage.providerCumulativeOutputTokens') AS cum_output_tokens`
      : `metadata->'tokenUsage'->>'inputTokens' AS input_tokens,
         metadata->'tokenUsage'->>'outputTokens' AS output_tokens,
         metadata->'tokenUsage'->>'totalTokens' AS total_tokens,
         metadata->'tokenUsage'->>'providerCumulativeInputTokens' AS cum_input_tokens,
         metadata->'tokenUsage'->>'providerCumulativeOutputTokens' AS cum_output_tokens`;

    let sessionRows: any[] = [];
    try {
      const sessionsRes = await this.db.query(
        `SELECT id, workspace_id, provider, model, title, created_at, updated_at, last_activity, ${tokenSelect}
         FROM ai_sessions`
      );
      sessionRows = sessionsRes.rows as any[];
    } catch {
      // Fallback for test mocks or schemas without JSON extraction
      const sessionsRes = await this.db.query(
        `SELECT id, workspace_id, provider, model, title, metadata, created_at, updated_at, last_activity
         FROM ai_sessions`
      );
      sessionRows = sessionsRes.rows as any[];
    }

    const sessionMap = new Map<
      string,
      {
        id: string;
        workspaceId: string;
        provider: AgentProviderKey;
        model: string;
        title: string;
        createdMs: number;
        dateKey: string;
        monthKey: string;
        hour: number;
        dayOfWeek: number;
        tokens: { input: number; output: number; total: number };
        inRange: boolean;
      }
    >();

    const yearsSet = new Set<number>([nowParts.year]);

    for (const row of sessionRows) {
      const createdMs = toMillis(row.created_at) ?? toMillis(row.updated_at) ?? toMillis(row.last_activity);
      if (createdMs === null) continue;
      const parts = toLocalDateParts(createdMs, tzOffset);
      yearsSet.add(parts.year);

      const provider = normalizeProvider(row.provider, row.model);
      const model = normalizeModelName(provider, row.model);
      let tokens: { input: number; output: number; total: number };
      if (row.metadata !== undefined) {
        tokens = extractSessionTokens(parseJsonSafe(row.metadata));
      } else {
        const input = Number(row.input_tokens) || Number(row.cum_input_tokens) || 0;
        const output = Number(row.output_tokens) || Number(row.cum_output_tokens) || 0;
        const total = Number(row.total_tokens) || input + output;
        tokens = { input, output, total };
      }
      const inRange = parts.dateKey >= rangeStartYmd && parts.dateKey <= rangeEndYmd;

      sessionMap.set(String(row.id), {
        id: String(row.id),
        workspaceId: String(row.workspace_id || 'default'),
        provider,
        model,
        title: String(row.title || 'Untitled session'),
        createdMs,
        dateKey: parts.dateKey,
        monthKey: parts.monthKey,
        hour: parts.hour,
        dayOfWeek: parts.dayOfWeek,
        tokens,
        inRange,
      });
    }

    // 2. Stream user prompts (direction = 'input') in keyset-paginated batches of 2500
    // with substr(content, 1, 600) so each worker response stays ~1.5 MB and never hits
    // sqliteWorker's ResponseTooLargeError cap (even with 50k+ messages).
    const hiddenClause = isSqlite
      ? '(hidden = 0 OR hidden IS NULL)'
      : '(hidden = FALSE OR hidden IS NULL)';
    const dateParams = isSqlite
      ? [sqlStartDate.toISOString(), sqlEndDate.toISOString()]
      : [sqlStartDate, sqlEndDate];

    // 3. Load tool usage counters within the date window
    let toolRows: any[] = [];
    try {
      const toolRes = await this.db.query(
        `SELECT tool_name, mcp_server, provider, project_path, day, count, error_count
         FROM tool_usage_counters
         WHERE day >= $1 AND day <= $2`,
        [rangeStartYmd, rangeEndYmd]
      );
      toolRows = toolRes.rows as any[];
    } catch (err) {
      console.error('[YearInReviewService] Failed to query tool_usage_counters:', err);
      toolRows = [];
    }

    // Day-level accumulator
    interface DayAcc {
      sessions: number;
      prompts: number;
      toolCalls: number;
      providerCounts: Record<AgentProviderKey, number>;
      modelCounts: Map<string, number>;
    }
    const dayMap = new Map<string, DayAcc>();
    const ensureDay = (dateKey: string): DayAcc => {
      let acc = dayMap.get(dateKey);
      if (!acc) {
        acc = {
          sessions: 0,
          prompts: 0,
          toolCalls: 0,
          providerCounts: { claude: 0, codex: 0, gemini: 0, other: 0 },
          modelCounts: new Map(),
        };
        dayMap.set(dateKey, acc);
      }
      return acc;
    };

    // Provider + Model + Workspace + Hour + Weekday + Month accumulators
    const providerAcc: Record<
      AgentProviderKey,
      { sessions: number; prompts: number; toolCalls: number; totalTokens: number; models: Set<string> }
    > = {
      claude: { sessions: 0, prompts: 0, toolCalls: 0, totalTokens: 0, models: new Set() },
      codex: { sessions: 0, prompts: 0, toolCalls: 0, totalTokens: 0, models: new Set() },
      gemini: { sessions: 0, prompts: 0, toolCalls: 0, totalTokens: 0, models: new Set() },
      other: { sessions: 0, prompts: 0, toolCalls: 0, totalTokens: 0, models: new Set() },
    };

    const modelAcc = new Map<
      string,
      {
        provider: AgentProviderKey;
        model: string;
        sessions: number;
        prompts: number;
        toolCalls: number;
        toolErrors: number;
        totalTokens: number;
      }
    >();
    const ensureModel = (provider: AgentProviderKey, model: string) => {
      const key = `${provider}::${model}`;
      let entry = modelAcc.get(key);
      if (!entry) {
        entry = { provider, model, sessions: 0, prompts: 0, toolCalls: 0, toolErrors: 0, totalTokens: 0 };
        modelAcc.set(key, entry);
      }
      return entry;
    };

    const workspaceSet = new Set<string>();
    const hourCounts = new Array<number>(24).fill(0);
    const weekdayCounts = new Array<number>(7).fill(0);
    const monthSessionCounts = new Map<string, number>();

    let totalSessions = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalTokens = 0;

    for (const s of sessionMap.values()) {
      if (!s.inRange) continue;
      totalSessions += 1;
      totalInputTokens += s.tokens.input;
      totalOutputTokens += s.tokens.output;
      totalTokens += s.tokens.total;
      workspaceSet.add(s.workspaceId);
      hourCounts[s.hour] += 1;
      weekdayCounts[s.dayOfWeek] += 1;
      monthSessionCounts.set(s.monthKey, (monthSessionCounts.get(s.monthKey) || 0) + 1);

      const pAcc = providerAcc[s.provider];
      pAcc.sessions += 1;
      pAcc.totalTokens += s.tokens.total;
      pAcc.models.add(s.model);

      const mAcc = ensureModel(s.provider, s.model);
      mAcc.sessions += 1;
      mAcc.totalTokens += s.tokens.total;

      const dAcc = ensureDay(s.dateKey);
      dAcc.sessions += 1;
      dAcc.providerCounts[s.provider] += 1;
      dAcc.modelCounts.set(s.model, (dAcc.modelCounts.get(s.model) || 0) + 1);
    }

    // Monthly profanity & politeness accumulator (pre-seed 12 months in window)
    const profanityMonthMap = new Map<
      string,
      { label: string; prompts: number; profanityCount: number; politeCount: number }
    >();
    {
      const [sy, sm] = rangeStartYmd.split('-').map(Number);
      const [ey, em] = rangeEndYmd.split('-').map(Number);
      let cy = sy;
      let cm = sm - 1;
      while (cy < ey || (cy === ey && cm <= em - 1)) {
        const key = `${cy}-${String(cm + 1).padStart(2, '0')}`;
        profanityMonthMap.set(key, {
          label: MONTH_SHORT[cm],
          prompts: 0,
          profanityCount: 0,
          politeCount: 0,
        });
        cm += 1;
        if (cm >= 12) {
          cm = 0;
          cy += 1;
        }
      }
    }

    let totalPrompts = 0;
    let totalProfanity = 0;
    let totalPolite = 0;
    const wordCounts = new Map<string, number>();
    const dayProfanity = new Map<string, { count: number; sessionTitle: string | null }>();

    const BATCH_SIZE = 2500;
    let lastMessageId = 0;
    let batchCount = 0;
    const MAX_BATCHES = 200; // Safety cap: up to 500k prompts

    try {
      while (batchCount < MAX_BATCHES) {
        batchCount += 1;
        const msgRes = await this.db.query(
          `SELECT id, session_id, substr(content, 1, 600) AS content, created_at, hidden
           FROM ai_agent_messages
           WHERE direction = 'input'
             AND ${hiddenClause}
             AND created_at >= $1
             AND created_at <= $2
             AND id > $3
           ORDER BY id ASC
           LIMIT ${BATCH_SIZE}`,
          [dateParams[0], dateParams[1], lastMessageId]
        );
        const batch = msgRes.rows as any[];
        if (batch.length === 0) break;

        let progressed = false;
        for (const row of batch) {
          const rowId = Number(row.id);
          if (Number.isFinite(rowId) && rowId > lastMessageId) {
            lastMessageId = rowId;
            progressed = true;
          }

          if (isTruthyDbBool(row.hidden)) continue;
          const ms = toMillis(row.created_at);
          if (ms === null) continue;
          const parts = toLocalDateParts(ms, tzOffset);
          if (parts.dateKey < rangeStartYmd || parts.dateKey > rangeEndYmd) continue;

          const rawContent = typeof row.content === 'string' ? row.content : '';
          const content = extractUserPromptText(rawContent);
          if (!content.trim()) continue;

          totalPrompts += 1;
          hourCounts[parts.hour] += 1;
          weekdayCounts[parts.dayOfWeek] += 1;

          const session = sessionMap.get(String(row.session_id));
          const provider: AgentProviderKey = session ? session.provider : 'other';

          const dAcc = ensureDay(parts.dateKey);
          dAcc.prompts += 1;
          dAcc.providerCounts[provider] += 1;
          if (session) {
            dAcc.modelCounts.set(session.model, (dAcc.modelCounts.get(session.model) || 0) + 1);
            providerAcc[provider].prompts += 1;
            ensureModel(provider, session.model).prompts += 1;
          }

          const tone = scanPromptTone(content);
          const mBucket = profanityMonthMap.get(parts.monthKey);
          if (mBucket) {
            mBucket.prompts += 1;
            mBucket.profanityCount += tone.profanityTotal;
            mBucket.politeCount += tone.politeCount;
          }

          if (tone.profanityTotal > 0) {
            totalProfanity += tone.profanityTotal;
            for (const hit of tone.profanityHits) {
              wordCounts.set(hit.label, (wordCounts.get(hit.label) || 0) + hit.count);
            }
            const prev = dayProfanity.get(parts.dateKey);
            dayProfanity.set(parts.dateKey, {
              count: (prev?.count || 0) + tone.profanityTotal,
              sessionTitle: prev?.sessionTitle || session?.title || null,
            });
          }
          totalPolite += tone.politeCount;
        }

        if (batch.length < BATCH_SIZE || !progressed) break;
      }
    } catch (err) {
      console.error('[YearInReviewService] Failed to stream ai_agent_messages:', err);
    }

    // Aggregate tool usage counters
    let totalToolCalls = 0;
    let totalToolErrors = 0;
    const toolCatAcc = new Map<string, { count: number; errorCount: number }>();
    const toolNameAcc = new Map<string, { count: number; mcpServer: string | null }>();

    for (const row of toolRows) {
      const dayKey = String(row.day || '').slice(0, 10);
      if (!dayKey || dayKey < rangeStartYmd || dayKey > rangeEndYmd) continue;
      const count = Number(row.count) || 0;
      const errorCount = Number(row.error_count) || 0;
      if (count <= 0) continue;

      totalToolCalls += count;
      totalToolErrors += errorCount;

      const provider = normalizeProvider(row.provider, null);
      providerAcc[provider].toolCalls += count;

      const dAcc = ensureDay(dayKey);
      dAcc.toolCalls += count;
      // Weight tool calls modestly so a single tool-heavy run doesn't swamp session/prompt provider signal
      dAcc.providerCounts[provider] += Math.max(1, Math.round(count / 10));

      const toolName = String(row.tool_name || 'unknown');
      const mcpServer = row.mcp_server ? String(row.mcp_server) : null;
      const cat = categorizeTool(toolName, mcpServer);
      const prevCat = toolCatAcc.get(cat) || { count: 0, errorCount: 0 };
      prevCat.count += count;
      prevCat.errorCount += errorCount;
      toolCatAcc.set(cat, prevCat);

      const prevTool = toolNameAcc.get(toolName) || { count: 0, mcpServer };
      prevTool.count += count;
      toolNameAcc.set(toolName, prevTool);
    }

    // Build 53-week Sunday-aligned GitHub activity grid
    const [endY, endM, endD] = rangeEndYmd.split('-').map(Number);
    const [startY, startM, startD] = rangeStartYmd.split('-').map(Number);
    const gridStart = new Date(Date.UTC(startY, startM - 1, startD));
    gridStart.setUTCDate(gridStart.getUTCDate() - gridStart.getUTCDay()); // Align to Sunday

    const gridEnd = new Date(Date.UTC(endY, endM - 1, endD));
    const todayYmd = nowParts.dateKey;

    const rawDays: Array<{
      date: string;
      acc: DayAcc | undefined;
      isFuture: boolean;
      inRange: boolean;
      totalActions: number;
    }> = [];

    const cursor = new Date(gridStart);
    while (cursor <= gridEnd || cursor.getUTCDay() !== 0) {
      const ymd = formatYmdUtc(cursor);
      const inRange = ymd >= rangeStartYmd && ymd <= rangeEndYmd;
      const isFuture = ymd > todayYmd || !inRange;
      const acc = inRange ? dayMap.get(ymd) : undefined;
      const totalActions = acc ? acc.sessions + acc.prompts + acc.toolCalls : 0;
      rawDays.push({ date: ymd, acc, isFuture, inRange, totalActions });
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      if (rawDays.length >= 54 * 7) break;
    }

    // Compute quartile thresholds for 1..4 levels
    const nonZeroActions = rawDays
      .filter((d) => !d.isFuture && d.totalActions > 0)
      .map((d) => d.totalActions)
      .sort((a, b) => a - b);

    const q = (p: number) =>
      nonZeroActions.length === 0
        ? 1
        : nonZeroActions[Math.min(nonZeroActions.length - 1, Math.floor(nonZeroActions.length * p))];
    const t1 = q(0.25);
    const t2 = q(0.5);
    const t3 = q(0.8);

    const weeks: YearInReviewDay[][] = [];
    const monthLabels: Array<{ weekIndex: number; label: string }> = [];
    let lastLabeledMonth = -1;

    let activeDays = 0;
    let crossAgentDays = 0;
    let longestStreakDays = 0;
    let longestStreakStart: string | null = null;
    let longestStreakEnd: string | null = null;
    let runningStreak = 0;
    let runningStart: string | null = null;
    let busiestDay: { date: string; actions: number; sessions: number } | null = null;

    for (let i = 0; i < rawDays.length; i += 7) {
      const weekSlice = rawDays.slice(i, i + 7);
      const weekIndex = weeks.length;

      // Label month at the first week containing the 1st of a month (or week 0)
      const firstOfMonth = weekSlice.find((d) => d.inRange && d.date.endsWith('-01'));
      if (firstOfMonth) {
        const mNum = Number(firstOfMonth.date.slice(5, 7)) - 1;
        if (mNum !== lastLabeledMonth) {
          // Avoid overlapping week 0 label if the next month starts on week 1 or 2
          if (monthLabels.length === 1 && monthLabels[0].weekIndex === 0 && weekIndex <= 2) {
            monthLabels.pop();
          }
          monthLabels.push({ weekIndex, label: MONTH_SHORT[mNum] });
          lastLabeledMonth = mNum;
        }
      } else if (weekIndex === 0) {
        const firstInRange = weekSlice.find((d) => d.inRange) || weekSlice[0];
        const mNum = Number(firstInRange.date.slice(5, 7)) - 1;
        monthLabels.push({ weekIndex: 0, label: MONTH_SHORT[mNum] });
        lastLabeledMonth = mNum;
      }

      const weekDays: YearInReviewDay[] = weekSlice.map((item) => {
        const acc = item.acc;
        const providerCounts: Record<AgentProviderKey, number> = acc
          ? { ...acc.providerCounts }
          : { claude: 0, codex: 0, gemini: 0, other: 0 };

        let dominantProvider: AgentProviderKey | null = null;
        let maxP = 0;
        let activeProvidersToday = 0;
        for (const key of ['claude', 'codex', 'gemini', 'other'] as AgentProviderKey[]) {
          if (providerCounts[key] > 0) activeProvidersToday += 1;
          if (providerCounts[key] > maxP) {
            maxP = providerCounts[key];
            dominantProvider = key;
          }
        }

        let topModel: string | null = null;
        if (acc && acc.modelCounts.size > 0) {
          let maxM = 0;
          for (const [m, c] of acc.modelCounts.entries()) {
            if (c > maxM) {
              maxM = c;
              topModel = m;
            }
          }
        }

        let level: 0 | 1 | 2 | 3 | 4 = 0;
        if (!item.isFuture && item.totalActions > 0) {
          if (item.totalActions >= t3) level = 4;
          else if (item.totalActions >= t2) level = 3;
          else if (item.totalActions >= t1) level = 2;
          else level = 1;

          activeDays += 1;
          if (activeProvidersToday >= 2) crossAgentDays += 1;

          if (!busiestDay || item.totalActions > busiestDay.actions) {
            busiestDay = {
              date: item.date,
              actions: item.totalActions,
              sessions: acc?.sessions || 0,
            };
          }

          if (runningStreak === 0) runningStart = item.date;
          runningStreak += 1;
          if (runningStreak > longestStreakDays) {
            longestStreakDays = runningStreak;
            longestStreakStart = runningStart;
            longestStreakEnd = item.date;
          }
        } else if (!item.isFuture) {
          runningStreak = 0;
          runningStart = null;
        }

        return {
          date: item.date,
          sessions: acc?.sessions || 0,
          prompts: acc?.prompts || 0,
          toolCalls: acc?.toolCalls || 0,
          totalActions: item.totalActions,
          level,
          dominantProvider,
          providerCounts,
          topModel,
          isFuture: item.isFuture,
        };
      });

      weeks.push(weekDays);
    }

    // Current streak (walk backwards from today)
    let currentStreakDays = 0;
    const flatNonFuture = weeks.flat().filter((d) => !d.isFuture);
    for (let i = flatNonFuture.length - 1; i >= 0; i--) {
      if (flatNonFuture[i].totalActions > 0) {
        currentStreakDays += 1;
      } else if (i === flatNonFuture.length - 1) {
        // Allow today to still be empty without breaking yesterday's streak
        continue;
      } else {
        break;
      }
    }

    // Providers summary
    const providers: YearInReviewProviderSummary[] = (['claude', 'codex', 'gemini', 'other'] as AgentProviderKey[])
      .map((key) => {
        const p = providerAcc[key];
        return {
          key,
          label: PROVIDER_LABELS[key],
          sessions: p.sessions,
          sharePct: totalSessions > 0 ? Math.round((p.sessions / totalSessions) * 100) : 0,
          prompts: p.prompts,
          toolCalls: p.toolCalls,
          totalTokens: p.totalTokens,
          models: Array.from(p.models).slice(0, 4),
        };
      })
      .filter((p) => p.sessions > 0 || p.toolCalls > 0)
      .sort((a, b) => b.sessions - a.sessions || b.toolCalls - a.toolCalls);

    // Model scoreboard
    const modelScoreboard: YearInReviewModelRow[] = Array.from(modelAcc.values())
      .map((m) => ({
        provider: m.provider,
        model: m.model,
        sessions: m.sessions,
        prompts: m.prompts,
        avgPromptsPerSession: m.sessions > 0 ? Math.round((m.prompts / m.sessions) * 10) / 10 : 0,
        toolCalls: m.toolCalls,
        toolSuccessRate:
          m.toolCalls > 0 ? Math.round(((m.toolCalls - m.toolErrors) / m.toolCalls) * 1000) / 10 : null,
        totalTokens: m.totalTokens,
      }))
      .sort((a, b) => b.sessions - a.sessions)
      .slice(0, 8);

    // Profanity monthly array + H1 vs H2 change
    const monthly: YearInReviewProfanityMonth[] = Array.from(profanityMonthMap.entries()).map(([monthKey, m]) => ({
      monthKey,
      label: m.label,
      prompts: m.prompts,
      profanityCount: m.profanityCount,
      ratePer100: m.prompts > 0 ? Math.round((m.profanityCount / m.prompts) * 1000) / 10 : 0,
      politeCount: m.politeCount,
      politeRatePer100: m.prompts > 0 ? Math.round((m.politeCount / m.prompts) * 1000) / 10 : 0,
    }));

    const mid = Math.floor(monthly.length / 2);
    const h1 = monthly.slice(0, mid);
    const h2 = monthly.slice(mid);
    const h1Prompts = h1.reduce((s, m) => s + m.prompts, 0);
    const h2Prompts = h2.reduce((s, m) => s + m.prompts, 0);
    const h1Rate = h1Prompts > 0 ? (h1.reduce((s, m) => s + m.profanityCount, 0) / h1Prompts) * 100 : 0;
    const h2Rate = h2Prompts > 0 ? (h2.reduce((s, m) => s + m.profanityCount, 0) / h2Prompts) * 100 : 0;
    const halfYearChangePct =
      h1Prompts >= 10 && h2Prompts >= 10 && h1Rate > 0
        ? Math.round(((h2Rate - h1Rate) / h1Rate) * 1000) / 10
        : null;

    let spiciestDay: { date: string; count: number; sessionTitle: string | null } | null = null;
    for (const [date, info] of dayProfanity.entries()) {
      if (!spiciestDay || info.count > spiciestDay.count) {
        spiciestDay = { date, count: info.count, sessionTitle: info.sessionTitle };
      }
    }

    const topWords = Array.from(wordCounts.entries())
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 6);

    // Peak hour, busiest month, favorite weekday
    let peakHour: number | null = null;
    let maxHourCount = 0;
    hourCounts.forEach((c, h) => {
      if (c > maxHourCount) {
        maxHourCount = c;
        peakHour = h;
      }
    });

    let favoriteDayOfWeek: string | null = null;
    let maxDayCount = 0;
    weekdayCounts.forEach((c, idx) => {
      if (c > maxDayCount) {
        maxDayCount = c;
        favoriteDayOfWeek = WEEKDAY_NAMES[idx];
      }
    });

    let busiestMonth: string | null = null;
    let busiestMonthSessions = 0;
    for (const [mk, count] of monthSessionCounts.entries()) {
      if (count > busiestMonthSessions) {
        busiestMonthSessions = count;
        const [y, m] = mk.split('-').map(Number);
        busiestMonth = `${MONTH_SHORT[m - 1]} ${y}`;
      }
    }

    // Tool categories & top tools
    const toolCategories: YearInReviewToolCategory[] = Array.from(toolCatAcc.entries())
      .map(([category, v]) => ({
        category,
        count: v.count,
        sharePct: totalToolCalls > 0 ? Math.round((v.count / totalToolCalls) * 100) : 0,
        errorCount: v.errorCount,
      }))
      .sort((a, b) => b.count - a.count);

    const topTools = Array.from(toolNameAcc.entries())
      .map(([name, v]) => ({ name, count: v.count, mcpServer: v.mcpServer }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    const toolSuccessRate =
      totalToolCalls > 0 ? Math.round(((totalToolCalls - totalToolErrors) / totalToolCalls) * 1000) / 10 : null;

    const archetype = buildArchetype({
      providers,
      totalSessions,
      totalPrompts,
      totalToolCalls,
      longestStreakDays,
      peakHour,
      halfYearChangePct,
      crossAgentDays,
    });

    const achievements: YearInReviewAchievement[] = [
      {
        id: 'model-agnostic',
        name: 'Model Agnostic',
        description: 'Shipped work with 3 or more distinct AI providers.',
        unlocked: providers.length >= 3,
        detail: `${providers.length} providers used`,
        tier: 'epic',
      },
      {
        id: 'zen-master',
        name: 'Zen Master',
        description: 'Cut prompt profanity rate by 30%+ from H1 to H2 (or kept it under 1%).',
        unlocked:
          (halfYearChangePct !== null && halfYearChangePct <= -30) ||
          (totalPrompts >= 50 && totalProfanity / totalPrompts < 0.01),
        detail:
          halfYearChangePct !== null
            ? `${halfYearChangePct > 0 ? '+' : ''}${halfYearChangePct}% H2 vs H1`
            : `${totalProfanity} total expletives`,
        tier: 'rare',
      },
      {
        id: 'iron-streak',
        name: '14-Day Iron Streak',
        description: 'Maintained at least 14 consecutive days of agent-assisted work.',
        unlocked: longestStreakDays >= 14,
        detail: `Best streak: ${longestStreakDays} days`,
        tier: longestStreakDays >= 30 ? 'epic' : 'rare',
      },
      {
        id: 'tool-virtuoso',
        name: 'Tool Virtuoso',
        description: 'Executed 5,000+ agent tool calls across your workspaces.',
        unlocked: totalToolCalls >= 5000,
        detail: `${totalToolCalls.toLocaleString()} tool calls`,
        tier: 'standard',
      },
      {
        id: 'cross-agent-tag-team',
        name: 'Tag-Team Operator',
        description: 'Used 2+ different AI providers on the same day at least 10 times.',
        unlocked: crossAgentDays >= 10,
        detail: `${crossAgentDays} multi-agent days`,
        tier: 'rare',
      },
      {
        id: 'polite-partner',
        name: 'Polite Partner',
        description: 'Said thanks or please more often than you swore.',
        unlocked: totalPrompts >= 20 && totalPolite > totalProfanity,
        detail: `${totalPolite} polite vs ${totalProfanity} spicy`,
        tier: 'standard',
      },
    ];

    const availableYears = Array.from(yearsSet).sort((a, b) => b - a);

    return {
      rangeLabel,
      range,
      availableYears,
      rangeStartDate: rangeStartYmd,
      rangeEndDate: rangeEndYmd,
      generatedAtMs: nowMs,
      summary: {
        totalSessions,
        totalPrompts,
        totalToolCalls,
        toolSuccessRate,
        totalInputTokens,
        totalOutputTokens,
        totalTokens,
        activeDays,
        longestStreakDays,
        longestStreakStart,
        longestStreakEnd,
        currentStreakDays,
        workspaceCount: workspaceSet.size,
        providerCount: providers.length,
        peakHour,
        busiestMonth,
        busiestMonthSessions,
        favoriteDayOfWeek,
        busiestDay,
        crossAgentDays,
      },
      archetype,
      activityGrid: {
        weeks,
        monthLabels,
      },
      providers,
      modelScoreboard,
      profanity: {
        monthly,
        totalProfanity,
        totalPolite,
        totalPrompts,
        halfYearChangePct,
        spiciestDay,
        topWords,
      },
      toolCategories,
      topTools,
      achievements,
    };
  }
}
