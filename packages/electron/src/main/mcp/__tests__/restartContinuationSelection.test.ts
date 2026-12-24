// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { selectRestartSessions } from '../restartContinuationSelection';

describe('selectRestartSessions without a caller', () => {
  it('keeps only the session the focused window is viewing', () => {
    const running = ['a', 'b', 'c'];
    const viewing = { a: false, b: true, c: false };
    expect(selectRestartSessions(running, viewing)).toEqual(['b']);
  });

  it('returns [] when the focused window views none of the running sessions', () => {
    const running = ['a', 'b'];
    const viewing = { a: false, b: false };
    expect(selectRestartSessions(running, viewing)).toEqual([]);
  });

  it('returns [] when there is no focused window (empty map)', () => {
    expect(selectRestartSessions(['a', 'b'], {})).toEqual([]);
  });

  it('ignores a viewed session that is not running/streaming', () => {
    // The focused window views 'z', but 'z' was not in the running set.
    expect(selectRestartSessions(['a', 'b'], { z: true })).toEqual([]);
  });
});

describe('restart with a known caller', () => {
  it('resumes the requester without a focused window', () => {
    expect(selectRestartSessions(['caller'], {}, 'caller')).toEqual(['caller']);
  });

  it('never resumes a different focused session even if the caller stopped', () => {
    expect(selectRestartSessions(['other', 'caller'], { other: true }, 'caller')).toEqual(['caller']);
    expect(selectRestartSessions(['other'], { other: true }, 'caller')).toEqual([]);
  });
});
