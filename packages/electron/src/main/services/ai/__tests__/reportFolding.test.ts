// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { countReportParts, formatReportFollowUp } from '../reportFolding';

describe('reportFolding', () => {
  it('counts every follow-up appended to a folded report row', () => {
    const at = new Date(2026, 10, 30, 9, 5);
    let row = 'R1 found\n[12:00] a bracketed line in the report body';
    expect(countReportParts(row)).toBe(1);
    row += formatReportFollowUp('R2 fixed', at);
    row += formatReportFollowUp('tests pass', at);
    expect(row).toContain('\n\n[follow-up queued 09:05]\nR2 fixed');
    expect(countReportParts(row)).toBe(3);
  });
});
