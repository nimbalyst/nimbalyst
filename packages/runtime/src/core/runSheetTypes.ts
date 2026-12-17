/**
 * The run sheet model: what the fenced blocks of an orchestration run sheet
 * parse to, and the shapes the pure functions in `core/runSheet.ts` take and
 * return.
 *
 * A run sheet is a markdown file a coordinating session edits by hand. It
 * records only what the app cannot observe (steps, owners, the stage each step
 * reached, findings, gate results). Everything observable (whether a session
 * is running, its model) is joined in by
 * the host at render time, so it is never written here.
 *
 * React-free and editor-free so the main process can import it.
 */

/** `runSheet:` in the file's frontmatter. Its presence marks a file as a run sheet. */
export interface RunSheetFrontmatter {
  tracker?: string;
  plan?: string;
  /** What the operator allowed without asking. Displayed only; gates nothing. */
  allowed: string[];
  /** What the coordinator must ask before doing. Displayed only. */
  ask: string[];
}

export interface RunSheetStepChild {
  title: string;
  done: boolean;
}

export interface RunSheetStep {
  /** Always a string, whatever YAML made of it (`3`, `3.1`, `a`). */
  id: string;
  title: string;
  /** A session id, or `this` for the coordinator. Absent when unassigned. */
  owner?: string;
  /**
   * The highest stage reached, by name from the block's `stages`. Absent,
   * `planned`, or a name not in `stages` all mean no stage reached.
   */
  stage?: string;
  /** Optional coordinator estimate, in whole percentage points (0–100). */
  progress?: number;
  evidence?: string;
  /**
   * Paths or globs this step owns, relative to the root the sheet lives in
   * (the worktree when the coordinator runs in one, else the workspace), with
   * `../` for a repository outside it.
   */
  files?: string[];
  steps?: RunSheetStepChild[];
}

/** A ```` ```steps ```` fence. */
export interface RunSheetStepsBlock {
  /** Ordered stage names, set by the template. */
  stages: string[];
  /** The stage that counts as accepted in rollups. Defaults to the last stage. */
  acceptedAt?: string;
  items: RunSheetStep[];
}

export type RunSheetFindingState =
  | 'open'
  | 'accepted'
  | 'fixed'
  | 'verified'
  | 'closed'
  | 'wont-fix';

/** States that still need work. The rest are resolved. */
export const RUN_SHEET_UNRESOLVED_FINDING_STATES: readonly RunSheetFindingState[] = [
  'open',
  'accepted',
  'fixed',
];

export interface RunSheetFinding {
  id: string;
  round?: number;
  /** The step id this finding is against. */
  step?: string;
  severity?: string;
  state: RunSheetFindingState;
  /** Who set the state, when that was a person (`user`). */
  by?: string;
  /** One line a person gave with the state they set. */
  reason?: string;
  text: string;
}

/** A ```` ```findings ```` fence. */
export interface RunSheetFindingsBlock {
  /** Reviewer session id. */
  reviewer?: string;
  items: RunSheetFinding[];
}

export interface RunSheetGate {
  /** Free text; `green` and `red` get a color. */
  result: string;
  /** When the gate ran, as written (ISO date-time). Always a string. */
  at?: string;
  summary?: string;
  log?: string;
}

export interface RunSheetShipRepo {
  repo: string;
  gate?: RunSheetGate;
  /** Commit id. Always a string, even when YAML reads it as a number. */
  commit?: string;
  deploy?: string;
}

/** A ```` ```ship ```` fence. The body is a mapping with `repos:`. */
export interface RunSheetShipBlock {
  repos: RunSheetShipRepo[];
}

/** A fence body either parses, or yields a message for the "could not be read" state. */
export type RunSheetParse<T> = { ok: true; value: T } | { ok: false; error: string };

/** A `decision` fence found in the sheet, reduced to what rollups need. */
export interface RunSheetQuestion {
  id?: string;
  ask: string;
  sealed: boolean;
}

/** Every run sheet block found in one markdown file, in document order. */
export interface RunSheetDoc {
  /** True when the frontmatter has `runSheet:`. */
  isRunSheet: boolean;
  /** The first H1. */
  title?: string;
  /** The first paragraph after the H1. */
  goal?: string;
  frontmatter: RunSheetFrontmatter;
  steps: RunSheetStepsBlock[];
  findings: RunSheetFindingsBlock[];
  ship: RunSheetShipBlock[];
  questions: RunSheetQuestion[];
  /** Fences that failed to parse. The rest of the sheet is still usable. */
  errors: { block: 'steps' | 'findings' | 'ship'; message: string }[];
}

export interface RunSheetStepRollup {
  id: string;
  title: string;
  owner?: string;
  /** Number of stages reached, 0..stageCount. */
  reached: number;
  stageCount: number;
  accepted: boolean;
  blocked: boolean;
  /** Partial estimate for an active step, when available. */
  progress?: number;
  /** An unresolved finding names this step. */
  inFixRound: boolean;
}

export interface RunSheetRollup {
  steps: RunSheetStepRollup[];
  totalSteps: number;
  acceptedSteps: number;
  fixRoundSteps: number;
  openQuestions: number;
  decidedQuestions: number;
  /** New findings per review round, ascending by round. */
  findingsByRound: { round: number; count: number }[];
  unresolvedFindings: number;
  resolvedFindings: number;
}
