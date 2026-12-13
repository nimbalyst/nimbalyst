/** Per-spawn reporting preferences apply within the user's delivery mode.
 * "none" is silent. "final" requests a result, and "messages" also
 * permits mid-run reports. Manual delivery suppresses lifecycle updates.
 */
import type { SettingValue } from '../../shared/settings/keys';

export type ChildReporting = 'none' | 'final' | 'messages';
export type ChildReportingMode = SettingValue<'ai.childReportingMode'>;

const VALUES: readonly ChildReporting[] = ['none', 'final', 'messages'];

/** Validates the tool argument; an omitted value falls back to the legacy notifyOnComplete flag. */
export function resolveChildReporting(reporting: unknown, notifyOnComplete = false): ChildReporting {
  if (reporting === undefined || reporting === null) return notifyOnComplete ? 'final' : 'none';
  if (VALUES.includes(reporting as ChildReporting)) return reporting as ChildReporting;
  throw new Error(`Invalid reporting "${String(reporting)}": expected none, final or messages`);
}

/** The child's standing instruction, appended to its system prompt as its session directive. */
export function childReportingDirective(reporting: ChildReporting, callerSessionId: string, mode: ChildReportingMode = 'automatic'): string {
  if (reporting === 'none') return '';
  const progress = reporting === 'messages'
    ? `The session that started you (${callerSessionId}) asked for reports. Send each material change once with send_prompt messageKind=report, unless your brief says otherwise. Limit reports to blockers, decisions or changes that affect other work. Put routine progress in the final response. Reports are batched for idle sessions. Do not resend an unread report.`
    : `The session that started you (${callerSessionId}) requested final reporting. Avoid status and acknowledgement messages.`;
  const final = mode === 'automatic'
    ? 'Your final response is delivered to it automatically while automatic reporting is enabled. Avoid duplicating automatic delivery.'
    : 'This child is in manual mode and no final response is forwarded automatically. Send a final report deliberately when warranted or requested.';
  const action = 'If your brief explicitly requests inspection, a decision, or continuation that automatic delivery will not cover, send one send_prompt with messageKind=instruction and interrupt=false. Include the requested action and the exact artifact link.';
  return `${progress} ${final} ${action}`;
}

/** Child-row metadata for a reporting mode. Written in the insert, before the first prompt is queued. */
export function childReportingMetadata(reporting: ChildReporting, callerSessionId: string, mode: ChildReportingMode): Record<string, unknown> {
  const directive = childReportingDirective(reporting, callerSessionId, mode);
  return {
    ...(reporting === 'none' ? { notifyParent: false } : {}),
    ...(mode === 'manual' && reporting !== 'none' ? { childReportingMode: mode } : {}),
    ...(directive ? { sessionDirective: directive } : {}),
  };
}
