/**
 * Text helpers for folding repeat orchestration reports into one queued row
 * (NIM-7822). A worker that reports every checkpoint to a coordinator in the
 * middle of a long turn used to add one queue row per message; 100+ rows then
 * took several turns to drain. The rows now collect per sender, each later
 * report under a follow-up marker that keeps its time.
 */

const MARKER = /^\[follow-up queued \d{2}:\d{2}\]$/gm;

/**
 * Number of unread reports a sender has in the folded row before the send
 * result starts telling it to stop sending progress.
 */
export const UNREAD_REPORT_WARNING_THRESHOLD = 3;

/** The text appended to a pending row: a blank line, a timed marker, the report. */
export function formatReportFollowUp(prompt: string, now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `\n\n[follow-up queued ${pad(now.getHours())}:${pad(now.getMinutes())}]\n${prompt}`;
}

/** How many reports a folded row holds: the original plus one per marker. */
export function countReportParts(prompt: string): number {
  return 1 + (prompt.match(MARKER)?.length ?? 0);
}

/** Guidance returned to a sender whose reports are piling up unread. */
export function unreadReportGuidance(parts: number): string | null {
  if (parts < UNREAD_REPORT_WARNING_THRESHOLD) return null;
  return `The recipient has not read your last ${parts} reports yet; they are queued as one message for its next turn. Stop sending progress, commits, test passes or acknowledgements. Send only a blocker, a contract change another session depends on, or a decision you need, and put everything else in your final response.`;
}
