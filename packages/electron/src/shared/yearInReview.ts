export type AgentProviderKey = 'claude' | 'codex' | 'gemini' | 'other';

export type YearInReviewRange = 'rolling-12m' | number;

export interface YearInReviewRequest {
  range?: YearInReviewRange;
  timezoneOffsetMinutes?: number;
}

export interface YearInReviewDay {
  /** YYYY-MM-DD in local calendar time */
  date: string;
  sessions: number;
  prompts: number;
  toolCalls: number;
  totalActions: number;
  /** 0..4 relative intensity across the period */
  level: 0 | 1 | 2 | 3 | 4;
  dominantProvider: AgentProviderKey | null;
  providerCounts: Record<AgentProviderKey, number>;
  topModel: string | null;
  isFuture: boolean;
}

export interface YearInReviewProviderSummary {
  key: AgentProviderKey;
  label: string;
  sessions: number;
  sharePct: number;
  prompts: number;
  toolCalls: number;
  totalTokens: number;
  models: string[];
}

export interface YearInReviewModelRow {
  provider: AgentProviderKey;
  model: string;
  sessions: number;
  prompts: number;
  avgPromptsPerSession: number;
  toolCalls: number;
  toolSuccessRate: number | null;
  totalTokens: number;
}

export interface YearInReviewProfanityMonth {
  monthKey: string;
  label: string;
  prompts: number;
  profanityCount: number;
  ratePer100: number;
  politeCount: number;
  politeRatePer100: number;
}

export interface YearInReviewProfanityStats {
  monthly: YearInReviewProfanityMonth[];
  totalProfanity: number;
  totalPolite: number;
  totalPrompts: number;
  /** Negative means profanity dropped from first half to second half */
  halfYearChangePct: number | null;
  spiciestDay: {
    date: string;
    count: number;
    sessionTitle: string | null;
  } | null;
  topWords: Array<{ label: string; count: number }>;
}

export interface YearInReviewToolCategory {
  category: string;
  count: number;
  sharePct: number;
  errorCount: number;
}

export interface YearInReviewAchievement {
  id: string;
  name: string;
  description: string;
  unlocked: boolean;
  detail: string;
  tier: 'standard' | 'rare' | 'epic';
}

export interface YearInReviewArchetype {
  title: string;
  subtitle: string;
  level: number;
  xp: number;
  nextLevelXp: number;
  badges: string[];
}

export interface YearInReviewReport {
  rangeLabel: string;
  range: YearInReviewRange;
  availableYears: number[];
  rangeStartDate: string;
  rangeEndDate: string;
  generatedAtMs: number;
  summary: {
    totalSessions: number;
    totalPrompts: number;
    totalToolCalls: number;
    toolSuccessRate: number | null;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalTokens: number;
    activeDays: number;
    longestStreakDays: number;
    longestStreakStart: string | null;
    longestStreakEnd: string | null;
    currentStreakDays: number;
    workspaceCount: number;
    providerCount: number;
    peakHour: number | null;
    busiestMonth: string | null;
    busiestMonthSessions: number;
    favoriteDayOfWeek: string | null;
    busiestDay: { date: string; actions: number; sessions: number } | null;
    crossAgentDays: number;
  };
  archetype: YearInReviewArchetype;
  activityGrid: {
    weeks: YearInReviewDay[][];
    monthLabels: Array<{ weekIndex: number; label: string }>;
  };
  providers: YearInReviewProviderSummary[];
  modelScoreboard: YearInReviewModelRow[];
  profanity: YearInReviewProfanityStats;
  toolCategories: YearInReviewToolCategory[];
  topTools: Array<{ name: string; count: number; mcpServer: string | null }>;
  achievements: YearInReviewAchievement[];
}

export interface ExportYearInReviewGifRequest {
  /** Base64-encoded PNG data URLs or raw RGBA buffers? We send raw RGBA base64 for fast decode. */
  width: number;
  height: number;
  framesRgbaBase64: string[];
  /** Delay per frame in centiseconds (100 = 1s) */
  delaysCentisecs: number[];
  defaultFileName?: string;
}

export interface ExportYearInReviewGifResult {
  canceled: boolean;
  filePath?: string;
  sizeBytes?: number;
}
