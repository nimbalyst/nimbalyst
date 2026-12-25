// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  hasRunningTasks,
  shouldDeferTeardownForSubagents,
  resolvePromptEndDelay,
  resolveShellDrainMs,
  DEFAULT_SHELL_DRAIN_MS,
  shouldExitDrain,
  classifyDrainOutcome,
  shouldSettleTaskFromToolResult,
  shouldRecordTerminalNotification,
  mapTaskUpdatedPatchStatus,
  shouldApplyTaskUpdatedStatus,
  isNotificationFlushResult,
  shouldArmGraceTimerForResult,
  shouldContinueWithTaskResults,
  buildTaskResultContinuationMessage,
  summarizeBackgroundWait,
} from '../subagentDrain';
import { adoptAcknowledgedLaunch, applySystemTaskChunk, recordBackgroundEvidence, type TrackedSystemTask } from '../systemTaskChunks';

describe('resumed Claude agents', () => {
  function stream() {
    const tasks = new Map<string, TrackedSystemTask>();
    const notifications: Parameters<typeof applySystemTaskChunk>[0]['notifications'] = [];
    const send = (subtype: string, run_id?: string, extra: Record<string, unknown> = {}) =>
      applySystemTaskChunk({ tasks, notifications, draining: false, graceExpired: false, subtype,
        chunk: { task_id: 'agent', run_id, ...extra } });
    const start = (run?: string) => send('task_started', run, { task_type: 'local_agent', is_backgrounded: true });
    const finish = (run?: string) => send('task_notification', run, { status: 'completed', summary: run });
    return { tasks, notifications, send, start, finish };
  }

  it('waits for each distinct run and discards stale progress, stops and starts', () => {
    const { tasks, notifications, send, start, finish } = stream();
    start('a');
    finish('a');
    start('b');
    send('task_progress', 'b', { usage: { tool_uses: 3 } });
    send('task_progress', 'a', { usage: { tool_uses: 8 } });
    send('task_updated', 'a', { patch: { status: 'killed' } });
    send('task_notification', 'a', { status: 'stopped' });
    start('a');
    expect(tasks.get('agent')).toMatchObject({ status: 'running', toolCount: 3 });
    finish('b');
    finish('b');
    start('b');
    start('a');
    expect(hasRunningTasks(tasks.values())).toBe(false);
    expect(notifications.map(n => n.summary)).toEqual(['a', 'b']);
  });

  it('does not revive an orphan on a duplicate start without a run id', () => {
    const { tasks, send, start } = stream();
    send('task_notification', undefined, { status: 'stopped', reason: 'worker_restart' });
    start();
    expect(tasks.get('agent')?.status).toBe('stopped');
  });

  it('holds a second stop that beats its start after a worker restart', () => {
    const { tasks, send, start, notifications } = stream();
    send('task_notification', undefined, { status: 'stopped', reason: 'worker_restart' });
    send('task_notification', 'b', { status: 'stopped', summary: 'b' });
    send('task_notification', 'a', { status: 'stopped', summary: 'stale' });
    expect(notifications).toHaveLength(0);
    start('b');
    start('b');
    expect(hasRunningTasks(tasks.values())).toBe(false);
    expect(notifications.map(n => n.summary)).toEqual(['b']);
  });

  it.each([
    ['worker_restart', 'stopped'],
    ['unfinished_at_resume', 'failed'],
    ['unfinished_at_resume', 'stopped'],
  ])('treats a %s close (%s) as history: it neither blocks, ends nor wakes for a run', (reason, status) => {
    const { tasks, send, start, finish, notifications } = stream();
    const orphan = () => send('task_notification', undefined, { status, reason, summary: 'orphan' });
    orphan();
    start('b');
    orphan();
    expect(tasks.get('agent')).toMatchObject({ status: 'running', runId: 'b' });
    finish('b');
    orphan();
    expect(hasRunningTasks(tasks.values())).toBe(false);
    expect(notifications.map(n => n.summary)).toEqual(['b']);
  });

  it.each([
    ['no run', undefined],
    ['an ended run', 'a'],
  ])('keeps events that beat the start of a run, after %s', (_name, earlier) => {
    const { tasks, send, start, finish, notifications } = stream();
    if (earlier) {
      start(earlier);
      finish(earlier);
    } else {
      send('task_notification', undefined, { status: 'stopped', reason: 'worker_restart', summary: 'orphan' });
    }
    send('task_updated', 'b', { patch: { is_backgrounded: true } });
    send('task_progress', 'a', { usage: { tool_uses: 8 } });
    expect(tasks.get('agent')).toMatchObject({ status: 'running', runId: 'b', toolCount: 0 });
    finish('b');
    start('b');
    expect(hasRunningTasks(tasks.values())).toBe(false);
    expect(notifications.map(n => n.summary)).toEqual([...(earlier ? [earlier] : []), 'b']);
  });

  it('waits for the result of a run whose completed update beats its start', () => {
    const { tasks, send, start, finish, notifications } = stream();
    start('a');
    finish('a');
    send('task_updated', 'b', { patch: { status: 'completed' } });
    start('b');
    expect(hasRunningTasks(tasks.values())).toBe(true);
    finish('b');
    expect(hasRunningTasks(tasks.values())).toBe(false);
    expect(notifications.map(n => n.summary)).toEqual(['a', 'b']);
  });

  it('does not mistake a reordered end for a restart, or revive a legacy duplicate', () => {
    const { tasks, start, finish, notifications } = stream();
    start('a');
    finish('a');
    finish('b');
    start('b');
    start('b');
    expect(hasRunningTasks(tasks.values())).toBe(false);
    expect(notifications.map(n => n.summary)).toEqual(['a', 'b']);
    const legacy = stream();
    legacy.start();
    legacy.finish();
    legacy.start();
    expect(hasRunningTasks(legacy.tasks.values())).toBe(false);
  });

  // Recorded from SDK 0.3.355: a background agent runs one shell command, ends,
  // and is resumed with SendMessage in the next turn, where it does so again.
  // Trimmed to the fields the reducer reads; 'lead result' is the lead's own.
  it('replays a recorded resume: waits for each run and wakes once with its result only', () => {
    const agent = { task_id: 'adb4e0f412dee3938' };
    const run = (runId: string, toolUseId: string, shellId: string, shellRun: string, word: string, tools: number) => {
      const own = { ...agent, run_id: runId, tool_use_id: toolUseId };
      const shell = { task_id: shellId, run_id: shellRun, owned_by_subagent: true };
      const description = `Sleep 4 seconds then echo ${word}`;
      return [
        ['task_started', { ...own, description: 'say one', is_backgrounded: true, task_type: 'local_agent' }, true],
        ['lead result', {}, true],
        ['task_progress', { ...own, usage: { tool_uses: tools }, last_tool_name: 'Bash' }, true],
        ['task_started', { ...shell, description, is_backgrounded: false, parent_task_id: agent.task_id, task_type: 'local_bash' }, true],
        ['task_notification', { ...shell, status: 'completed', output_file: '', summary: description }, true],
        ['task_updated', { ...agent, run_id: runId, patch: { status: 'completed' } }, true],
        ['task_notification', { ...own, status: 'completed', output_file: 'agent.output', summary: word, usage: { tool_uses: tools } }, false],
      ] as const;
    };
    const tasks = new Map<string, TrackedSystemTask>();
    const wakes: Array<Array<string | undefined>> = [];
    for (const frames of [
      run('0my26qge3-e21ca0f6', 'toolu_agent', 'bak0asl3b', '0my26qjqv-cf3d1304', 'one', 1),
      run('0my26qmdv-ddadf06e', 'toolu_send', 'bn1jkhte3', '0my26qp80-7668db15', 'two', 2),
    ]) {
      const notifications: Parameters<typeof applySystemTaskChunk>[0]['notifications'] = [];
      let draining = false;
      for (const [subtype, chunk, waits] of frames) {
        if (subtype === 'lead result') draining = shouldDeferTeardownForSubagents(hasRunningTasks(tasks.values()));
        else applySystemTaskChunk({ tasks, notifications, draining, graceExpired: false, subtype, chunk });
        expect(hasRunningTasks(tasks.values()), `${subtype} ${JSON.stringify(chunk)}`).toBe(waits);
      }
      expect(shouldExitDrain(true, draining, hasRunningTasks(tasks.values()))).toBe(true);
      wakes.push(notifications.map(n => n.summary));
    }
    expect(wakes).toEqual([['one'], ['two']]);
  });

  it('still reports a background shell that an agent left running', () => {
    const { tasks, notifications } = stream();
    const shell = { task_id: 'shell', run_id: 'a', owned_by_subagent: true };
    const apply = (subtype: string, extra: object) => applySystemTaskChunk({
      tasks, notifications, draining: true, graceExpired: false, subtype, chunk: { ...shell, ...extra } });
    apply('task_started', { task_type: 'local_bash', is_backgrounded: true });
    apply('task_notification', { status: 'completed', summary: 'built' });
    expect(notifications.map(n => n.summary)).toEqual(['built']);
  });
});

describe('shouldSettleTaskFromToolResult', () => {
  it('keeps a shell running only for its own launch acknowledgement', () => {
    const task = { taskId: 'shell-1', taskType: 'local_bash', status: 'running' };
    expect(shouldSettleTaskFromToolResult(task, 'Command was moved to the background (ID: shell-1)')).toBe(false);
    expect(shouldSettleTaskFromToolResult(task, 'Command running in background with ID: shell-2.')).toBe(true);
    expect(shouldSettleTaskFromToolResult(task, 'The service is running in the background')).toBe(true);
  });
  // Regression: NIM-1470. A backgrounded Bash returns its "Command running in
  // background with ID: ..." tool_result immediately, while the task is still
  // running. Settling the task on that acknowledgement made hasRunningTasks()
  // false at turn end, so the drain never engaged and the CLI subprocess (and
  // the build it was running) was killed at teardown.
  it('does not settle a local_bash task on its background-launch acknowledgement', () => {
    const task = { taskType: 'local_bash', status: 'running' };
    const ack =
      'Command running in background with ID: b0hywzbc1. Output is being written to: /tmp/tasks/b0hywzbc1.output.';
    expect(shouldSettleTaskFromToolResult(task, ack)).toBe(false);
  });

  // Updated for GitHub #1493: task TYPE is not evidence of backgroundness. The
  // CLI tracks foreground Bash calls as local_bash too, so with no flag the
  // acknowledgement text is what decides -- real output settles the task.
  it('settles a local_bash with no flag when the result is real output', () => {
    const task = { taskType: 'local_bash', status: 'running' };
    expect(shouldSettleTaskFromToolResult(task, 'exit code 0')).toBe(true);
  });

  it('does not settle a backgrounded sub-agent (task_updated is_backgrounded)', () => {
    const task = { taskType: 'local_agent', isBackgrounded: true, status: 'running' };
    expect(shouldSettleTaskFromToolResult(task, 'some agent output')).toBe(false);
  });

  it('does not settle any task on a "running in the background" acknowledgement', () => {
    const task = { taskType: 'local_agent', status: 'running' };
    expect(
      shouldSettleTaskFromToolResult(task, 'Task is now running in the background. Use TaskOutput to check.'),
    ).toBe(false);
  });

  // Regression: NIM-1556. The sub-agent background-launch acknowledgement no
  // longer says "running in the background" — it now reads "Async agent
  // launched successfully. ... The agent is working in the background." and
  // arrives as an array of content blocks. Both differences made the guard
  // settle the task at launch, so the drain never engaged and teardown killed
  // the sub-agent 5s after the lead turn ended.
  it('does not settle a backgrounded sub-agent on the "Async agent launched" acknowledgement', () => {
    const task = { taskType: 'local_agent', status: 'running' };
    const ack =
      'Async agent launched successfully. (This tool result is internal metadata — never quote or paste any part of it, including the agentId below, into a user-facing reply.)\n'
      + "agentId: a031abbe9a4b13f54 (internal ID - do not mention to user. Use SendMessage with to: 'a031abbe9a4b13f54', summary: '<5-10 word recap>' to continue this agent.)\n"
      + 'The agent is working in the background. You will be notified automatically when it completes.';
    expect(shouldSettleTaskFromToolResult(task, ack)).toBe(false);
  });

  it('does not settle on a launch acknowledgement delivered as content blocks', () => {
    const task = { taskType: 'local_agent', status: 'running' };
    expect(
      shouldSettleTaskFromToolResult(task, [
        { type: 'text', text: 'Async agent launched successfully.\nThe agent is working in the background.' },
      ]),
    ).toBe(false);
    expect(
      shouldSettleTaskFromToolResult(task, [
        { type: 'text', text: 'Task is now running in the background. Use TaskOutput to check.' },
      ]),
    ).toBe(false);
  });

  it('settles a foreground sub-agent whose tool call blocked until completion', () => {
    const task = { taskType: 'local_agent', status: 'running' };
    expect(shouldSettleTaskFromToolResult(task, 'Agent finished: findings attached.')).toBe(true);
  });

  it('does not settle a task that is not running', () => {
    const task = { taskType: 'local_agent', status: 'completed' };
    expect(shouldSettleTaskFromToolResult(task, 'done')).toBe(false);
  });

  it('settles on non-string content for a foreground sub-agent', () => {
    const task = { taskType: 'local_agent', status: 'running' };
    expect(shouldSettleTaskFromToolResult(task, [{ type: 'text', text: 'done' }])).toBe(true);
  });

  // Regression: GitHub #1493. The SDK tracks EVERY Bash call as a local_bash
  // task, not just backgrounded ones, and reports foregroundness on
  // task_started as is_backgrounded:false. Refusing to settle on taskType
  // alone left a foreground shell "running" and then had the provider stamp
  // isBackgrounded on it, so its terminal notification produced a bogus
  // "background task(s) you launched have settled" continuation turn.
  it('settles a foreground local_bash whose tool_result carries real output', () => {
    const task = { taskType: 'local_bash', isBackgrounded: false, status: 'running' };
    expect(shouldSettleTaskFromToolResult(task, 'exit code 0\nbuild ok')).toBe(true);
  });

  it('settles a foreground local_bash whose output arrives as content blocks', () => {
    const task = { taskType: 'local_bash', isBackgrounded: false, status: 'running' };
    expect(shouldSettleTaskFromToolResult(task, [{ type: 'text', text: 'ok' }])).toBe(true);
  });

  // The flag can be stale: a shell launched in the foreground and moved to the
  // background returns the launch acknowledgement before any task_updated
  // patch lands. The acknowledgement text still wins.
  it('does not settle a local_bash marked foreground when the result is a launch acknowledgement', () => {
    const task = { taskType: 'local_bash', isBackgrounded: false, status: 'running' };
    const ack =
      'Command running in background with ID: b0hywzbc1. Output is being written to: /tmp/tasks/b0hywzbc1.output.';
    expect(shouldSettleTaskFromToolResult(task, ack)).toBe(false);
  });

  // Older CLIs omit is_backgrounded entirely. The launch-acknowledgement
  // fallback is what has to carry NIM-1470 there.
  it('refuses a local_bash with no flag on its launch acknowledgement', () => {
    const task = { taskType: 'local_bash', status: 'running' };
    expect(
      shouldSettleTaskFromToolResult(task, 'Command running in background with ID: b0hywzbc1.'),
    ).toBe(false);
  });
});

describe('shouldRecordTerminalNotification', () => {
  it('records everything still running at the lead result while draining', () => {
    expect(shouldRecordTerminalNotification({ taskType: 'local_agent' }, true)).toBe(true);
    expect(shouldRecordTerminalNotification({ taskType: 'local_bash', isBackgrounded: false }, true)).toBe(true);
  });

  // A shell launched in the foreground and auto-backgrounded gets promoted at
  // the tool_result (the acknowledgement is the evidence), never via a patch.
  // That promotion is what has to carry it into the notification gate.
  it('records a local_bash promoted by its launch acknowledgement', () => {
    expect(shouldRecordTerminalNotification({ taskType: 'local_bash', isBackgrounded: true }, false)).toBe(true);
  });

  it('records a backgrounded task off the drain path (#1410)', () => {
    expect(shouldRecordTerminalNotification({ taskType: 'local_agent', isBackgrounded: true }, false)).toBe(true);
  });

  it('ignores a foreground sub-agent off the drain path', () => {
    expect(shouldRecordTerminalNotification({ taskType: 'local_agent' }, false)).toBe(false);
  });

  // Regression: GitHub #1493. Admitting every local_bash turned each ordinary
  // foreground Bash call into a queued "background task settled" continuation
  // turn once the CLI started reporting shell tasks for foreground commands.
  it('ignores a local_bash the SDK reported as foreground', () => {
    expect(shouldRecordTerminalNotification({ taskType: 'local_bash', isBackgrounded: false }, false)).toBe(false);
  });

  // Type alone is not evidence. An unpromoted local_bash ran in the foreground
  // and its output is already inline; a continuation would be a second, paid
  // turn reporting something the model has seen.
  it('ignores a local_bash with no background evidence at all', () => {
    expect(shouldRecordTerminalNotification({ taskType: 'local_bash' }, false)).toBe(false);
  });
});

describe('mapTaskUpdatedPatchStatus', () => {
  it('maps non-terminal states to running', () => {
    expect(mapTaskUpdatedPatchStatus('pending')).toBe('running');
    expect(mapTaskUpdatedPatchStatus('running')).toBe('running');
    expect(mapTaskUpdatedPatchStatus('paused')).toBe('running');
  });

  it('maps terminal states', () => {
    expect(mapTaskUpdatedPatchStatus('completed')).toBe('completed');
    expect(mapTaskUpdatedPatchStatus('failed')).toBe('failed');
    expect(mapTaskUpdatedPatchStatus('killed')).toBe('stopped');
  });

  it('returns undefined for absent/unknown status', () => {
    expect(mapTaskUpdatedPatchStatus(undefined)).toBeUndefined();
    expect(mapTaskUpdatedPatchStatus('something_new')).toBeUndefined();
  });
});

describe('shouldApplyTaskUpdatedStatus', () => {
  // Live-verification finding (NIM-1470): the CLI emits a terminal task_updated
  // patch BEFORE the task_notification. Settling the task from the patch made
  // shouldExitDrain break the loop before the notification chunk was read, so
  // drainTerminalNotifications stayed empty and the wake continuation never
  // fired. While draining, only task_notification may settle a task.
  it('does not apply a terminal status while draining', () => {
    expect(shouldApplyTaskUpdatedStatus('completed', true)).toBe(false);
    expect(shouldApplyTaskUpdatedStatus('failed', true)).toBe(false);
    expect(shouldApplyTaskUpdatedStatus('stopped', true)).toBe(false);
  });

  it('applies terminal status when not draining', () => {
    expect(shouldApplyTaskUpdatedStatus('completed', false)).toBe(true);
    expect(shouldApplyTaskUpdatedStatus('stopped', false)).toBe(true);
  });

  it('always applies non-terminal status; never applies undefined', () => {
    expect(shouldApplyTaskUpdatedStatus('running', true)).toBe(true);
    expect(shouldApplyTaskUpdatedStatus('running', false)).toBe(true);
    expect(shouldApplyTaskUpdatedStatus(undefined, false)).toBe(false);
  });
});

describe('isNotificationFlushResult', () => {
  // Regression: NIM-1470. Resuming a session with a stale background task, the
  // CLI emitted task_notification(stopped) chunks followed by an empty success
  // result (num_turns=0, 93ms) BEFORE processing the user's prompt. Ending the
  // turn there swallowed the prompt.
  const flushResult = { type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: '' };

  it('detects the flush result after task notifications with no assistant output', () => {
    expect(isNotificationFlushResult(flushResult, true, false)).toBe(true);
  });

  it('is not a flush result without a preceding task notification', () => {
    expect(isNotificationFlushResult(flushResult, false, false)).toBe(false);
  });

  it('is not a flush result once assistant output was seen', () => {
    expect(isNotificationFlushResult(flushResult, true, true)).toBe(false);
  });

  it('is not a flush result when the turn did real work or errored', () => {
    expect(
      isNotificationFlushResult({ ...flushResult, num_turns: 3, result: 'answer' }, true, false),
    ).toBe(false);
    expect(
      isNotificationFlushResult({ ...flushResult, subtype: 'error_during_execution' }, true, false),
    ).toBe(false);
    expect(isNotificationFlushResult({ ...flushResult, is_error: true }, true, false)).toBe(false);
  });
});

describe('shouldArmGraceTimerForResult', () => {
  // Regression: NIM-1470 follow-up. The grace-period timer that ends the
  // control channel after N seconds of stream silence must NOT arm on the
  // notification-flush result — the CLI keeps working (minutes of silence
  // during a background sub-agent), so arming there ended the channel mid-turn
  // and every later Bash tool_result failed "Stream closed" while the
  // subprocess ran away (chunkCount climbing past 400, promptController=ended).
  const flushResult = { type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: '' };
  const realResult = { type: 'result', subtype: 'success', is_error: false, num_turns: 3, result: 'answer' };

  it('does NOT arm on a notification-flush result (the runaway-subprocess bug)', () => {
    expect(shouldArmGraceTimerForResult(flushResult, true, false)).toBe(false);
  });

  it('arms on the real turn result', () => {
    expect(shouldArmGraceTimerForResult(realResult, true, false)).toBe(true);
  });

  it('arms on a plain result when no task notification preceded it', () => {
    // Without a preceding task notification it is not a flush, so it is the
    // real end-of-turn and must arm (unchanged behavior for normal turns).
    expect(shouldArmGraceTimerForResult(flushResult, false, false)).toBe(true);
  });

  it('never arms on a non-result chunk', () => {
    expect(shouldArmGraceTimerForResult({ type: 'assistant' }, true, false)).toBe(false);
    expect(shouldArmGraceTimerForResult({ type: 'user' }, false, false)).toBe(false);
  });
});

describe('shouldContinueWithTaskResults', () => {
  it('continues after a clean resolve with a completed or failed task', () => {
    expect(
      shouldContinueWithTaskResults('resolved', [
        { taskId: 'b1', description: 'build', status: 'completed' },
      ]),
    ).toBe(true);
    expect(
      shouldContinueWithTaskResults('resolved', [
        { taskId: 'b1', description: 'build', status: 'failed' },
      ]),
    ).toBe(true);
  });

  it('does not continue for stopped-only notifications (user stopped the task)', () => {
    expect(
      shouldContinueWithTaskResults('resolved', [
        { taskId: 'b1', description: 'build', status: 'stopped' },
      ]),
    ).toBe(false);
  });

  // Regression: GitHub #1355. A background shell (local_bash) streams no chunks
  // while it runs, so the drain grace timer never resets and closes stdin after
  // its window — the CLI then kills the shell and reports it 'stopped'. That is
  // OUR teardown, not a user stop, but it took the same silent path: the session
  // woke with no message at all and neither the agent nor the user could tell
  // "killed" from "stopped". A killed-by-teardown task must be reported.
  it('continues for a task our own teardown killed, unlike a user stop', () => {
    expect(
      shouldContinueWithTaskResults('resolved', [
        { taskId: 'b1', description: 'gh run watch', status: 'stopped', killedByTeardown: true },
      ]),
    ).toBe(true);
  });

  it('does not continue when the drain did not resolve cleanly', () => {
    expect(
      shouldContinueWithTaskResults('aborted', [
        { taskId: 'b1', description: 'build', status: 'completed' },
      ]),
    ).toBe(false);
    expect(shouldContinueWithTaskResults('resolved', [])).toBe(false);
  });
});

describe('buildTaskResultContinuationMessage', () => {
  it('includes description, status, summary and output file; skips stopped tasks', () => {
    const msg = buildTaskResultContinuationMessage([
      {
        taskId: 'b1',
        description: 'Run build:mac:local packaging',
        status: 'completed',
        summary: 'BUILD_EXIT=0',
        outputFile: '/tmp/tasks/b1.output',
      },
      { taskId: 'b2', description: 'stopped watcher', status: 'stopped' },
    ]);
    expect(msg).toContain('Run build:mac:local packaging');
    expect(msg).toContain('completed');
    expect(msg).toContain('BUILD_EXIT=0');
    expect(msg).toContain('/tmp/tasks/b1.output');
    expect(msg).not.toContain('stopped watcher');
  });

  // #1355: name the cause instead of leaving a bare "stopped". The agent reads
  // this to decide whether to re-run the work — an ambiguous status caused a
  // duplicate paid re-run in the reporter's workspace.
  it('reports a teardown kill as killed, names the grace window, and keeps a user stop out', () => {
    const msg = buildTaskResultContinuationMessage([
      {
        taskId: 'b1',
        description: 'gh run watch 32603089993',
        status: 'stopped',
        killedByTeardown: true,
        outputFile: '/tmp/tasks/b1.output',
      },
      { taskId: 'b2', description: 'user stopped watcher', status: 'stopped' },
    ]);
    expect(msg).toContain('gh run watch 32603089993');
    expect(msg).toContain('killed');
    expect(msg).toContain('/tmp/tasks/b1.output');
    expect(msg).not.toContain('user stopped watcher');
  });

  // 2026-11-07: the CLI had already written its own hand-back turn when the
  // drain closed it, so the resumed CLI answered that turn with a synthetic
  // "No response requested." and reported the finished task as stopped. The
  // agent took both for its own mistakes. The wake has to say they are not.
  it('tells the agent the placeholder reply and the stopped notice came from the closed process', () => {
    for (const status of ['completed', 'failed'] as const) {
      const msg = buildTaskResultContinuationMessage([{ taskId: 'a1', description: 'tenant 403 fix', status }]);
      expect(msg).toContain('"No response requested."');
      expect(msg).toContain('you did not write it');
      expect(msg).toContain("didn't finish before the previous session ended");
    }
  });

  // #2079: closing the CLI cancels the tool calls its own turn had in flight,
  // and the resumed CLI records them as the user declining. The agent then told
  // the user they had rejected something they never saw.
  it('tells the agent that tool calls cut off by the closed process were not declined by the user', () => {
    const msg = buildTaskResultContinuationMessage([{ taskId: 'a1', description: 'build', status: 'completed' }]);
    expect(msg).toContain("doesn't want to take this action");
    expect(msg).toContain('the user did not decline');
    // The live wake goes into the open CLI, which cancelled nothing.
    expect(buildTaskResultContinuationMessage([{ taskId: 'a1', description: 'build', status: 'completed' }], { processClosed: false }))
      .not.toContain('the user did not decline');
  });
});

describe('hasRunningTasks', () => {
  it('is false with no running tasks', () => {
    expect(hasRunningTasks([])).toBe(false);
    expect(hasRunningTasks([{ status: 'completed' }, { status: 'stopped' }])).toBe(false);
  });

  it('is true when at least one task is running', () => {
    expect(hasRunningTasks([{ status: 'completed' }, { status: 'running' }])).toBe(true);
  });
});

describe('shouldDeferTeardownForSubagents', () => {
  it('defers only while a sub-agent is still running', () => {
    expect(shouldDeferTeardownForSubagents(true)).toBe(true);
    expect(shouldDeferTeardownForSubagents(false)).toBe(false);
  });
});

describe('resolvePromptEndDelay', () => {
  const WINDOWS = { idle: 30_000, subagent: 300_000, shell: 1_800_000 };

  it('uses the short idle window when nothing is running', () => {
    expect(resolvePromptEndDelay([], WINDOWS)).toBe(30_000);
    expect(
      resolvePromptEndDelay(
        [{ status: 'completed', taskType: 'local_bash' }, { status: 'stopped' }],
        WINDOWS,
      ),
    ).toBe(30_000);
  });

  it('uses the sub-agent stall window for running sub-agents', () => {
    expect(resolvePromptEndDelay([{ status: 'running' }], WINDOWS)).toBe(300_000);
    expect(
      resolvePromptEndDelay([{ status: 'running', taskType: 'agent' }], WINDOWS),
    ).toBe(300_000);
  });

  // Regression: GitHub #1355. A local_bash task streams no chunks while it runs,
  // so it never reset the grace timer and the 5-minute sub-agent window killed
  // every background shell that outran it.
  it('uses the long shell window for a running background shell', () => {
    expect(
      resolvePromptEndDelay([{ status: 'running', taskType: 'local_bash' }], WINDOWS),
    ).toBe(1_800_000);
  });

  it('takes the max so a stalled sub-agent cannot cut short a live shell', () => {
    expect(
      resolvePromptEndDelay(
        [{ status: 'running' }, { status: 'running', taskType: 'local_bash' }],
        WINDOWS,
      ),
    ).toBe(1_800_000);
  });

  it('ignores a settled shell so it stops holding the stream open', () => {
    expect(
      resolvePromptEndDelay(
        [{ status: 'completed', taskType: 'local_bash' }, { status: 'running' }],
        WINDOWS,
      ),
    ).toBe(300_000);
  });
});

describe('resolveShellDrainMs', () => {
  it('waits for confirmed background shells and bounds unconfirmed shells', () => {
    const windows = { shell: resolveShellDrainMs({}), subagent: 300_000, idle: 30_000 };
    expect(resolvePromptEndDelay([{ status: 'running', taskType: 'local_bash', isBackgrounded: true }], windows)).toBeNull();
    expect(resolvePromptEndDelay([{ status: 'running', taskType: 'local_bash' }], windows)).toBe(DEFAULT_SHELL_DRAIN_MS);
    expect(DEFAULT_SHELL_DRAIN_MS).toBe(1_800_000);
  });

  it('honors a positive override', () => {
    expect(resolveShellDrainMs({ NIMBALYST_CC_SHELL_DRAIN_MS: '5000' })).toBe(5000);
  });

  it('falls back on a non-numeric or non-positive override', () => {
    expect(resolveShellDrainMs({ NIMBALYST_CC_SHELL_DRAIN_MS: 'soon' })).toBeNull();
    expect(resolveShellDrainMs({ NIMBALYST_CC_SHELL_DRAIN_MS: '0' })).toBeNull();
    expect(resolveShellDrainMs({ NIMBALYST_CC_SHELL_DRAIN_MS: '-1' })).toBeNull();
  });
});

describe('shouldExitDrain', () => {
  it('exits once draining and all sub-agents have resolved', () => {
    expect(shouldExitDrain(true, true, false)).toBe(true);
  });

  it('keeps draining while a sub-agent is still running', () => {
    expect(shouldExitDrain(true, true, true)).toBe(false);
  });

  it('does not exit-via-drain before complete was emitted or when not draining', () => {
    expect(shouldExitDrain(false, true, false)).toBe(false);
    expect(shouldExitDrain(true, false, false)).toBe(false);
  });
});

describe('classifyDrainOutcome', () => {
  it('does nothing when we were not draining', () => {
    expect(
      classifyDrainOutcome({ wasDraining: false, hasRunningTasks: true, cause: 'iterator-error' }),
    ).toEqual({ markStopped: false, autoContinue: false });
  });

  it('does nothing when no tasks are left running (clean resolve)', () => {
    expect(
      classifyDrainOutcome({ wasDraining: true, hasRunningTasks: false, cause: 'resolved' }),
    ).toEqual({ markStopped: false, autoContinue: false });
  });

  it('auto-continues on unexpected iterator end with tasks still running', () => {
    expect(
      classifyDrainOutcome({ wasDraining: true, hasRunningTasks: true, cause: 'iterator-done' }),
    ).toEqual({ markStopped: true, autoContinue: true });
    expect(
      classifyDrainOutcome({ wasDraining: true, hasRunningTasks: true, cause: 'iterator-error' }),
    ).toEqual({ markStopped: true, autoContinue: true });
  });

  it('marks stopped but does NOT auto-continue on user stop / supersede', () => {
    expect(
      classifyDrainOutcome({ wasDraining: true, hasRunningTasks: true, cause: 'aborted' }),
    ).toEqual({ markStopped: true, autoContinue: false });
    expect(
      classifyDrainOutcome({ wasDraining: true, hasRunningTasks: true, cause: 'interrupted' }),
    ).toEqual({ markStopped: true, autoContinue: false });
  });
});

describe('summarizeBackgroundWait', () => {
  const tasks = [
    { taskId: 'a', description: 'Run the gates', taskType: 'local_bash', status: 'running', startedAt: 100 },
    { taskId: 'b', description: 'Research', status: 'completed', startedAt: 50 },
  ];

  it('lists running tasks only once the lead turn is draining', () => {
    expect(summarizeBackgroundWait(false, tasks)).toEqual([]);
    expect(summarizeBackgroundWait(true, tasks)).toEqual([
      { taskId: 'a', description: 'Run the gates', taskType: 'local_bash', startedAt: 100 },
    ]);
  });
});

// V1-20: the rows of the state table beside adoptAcknowledgedLaunch. A shell the
// CLI acknowledged as launched must never end up in neither the acknowledged set
// nor a running tracked entry while it may still be running.
describe('acknowledged launch across every task event', () => {
  type Prior = 'acknowledged' | 'tracked running' | 'tracked terminal' | 'unknown';
  type After = 'acknowledged' | 'running' | 'terminal' | 'neither';
  const events: Array<{ name: string; subtype: string; chunk: Record<string, unknown>; terminal: { draining: boolean; idle: boolean } }> = [
    { name: 'task_started', subtype: 'task_started', chunk: { task_type: 'local_bash', description: 'sleep 300' }, terminal: { draining: false, idle: false } },
    { name: 'task_progress', subtype: 'task_progress', chunk: { usage: { tool_uses: 1 } }, terminal: { draining: false, idle: false } },
    ...['pending', 'running', 'paused'].map((status) => ({ name: `task_updated ${status}`, subtype: 'task_updated', chunk: { patch: { status } }, terminal: { draining: false, idle: false } })),
    ...['completed', 'failed', 'killed'].map((status) => ({ name: `task_updated ${status}`, subtype: 'task_updated', chunk: { patch: { status } }, terminal: { draining: false, idle: true } })),
    { name: 'task_updated without status', subtype: 'task_updated', chunk: { patch: { description: 'renamed' } }, terminal: { draining: false, idle: false } },
    { name: 'task_updated without patch', subtype: 'task_updated', chunk: {}, terminal: { draining: false, idle: false } },
    ...['completed', 'failed', 'stopped'].map((status) => ({ name: `task_notification ${status}`, subtype: 'task_notification', chunk: { status, summary: 'done' }, terminal: { draining: true, idle: true } })),
  ];

  function run(prior: Prior, event: typeof events[number], draining: boolean) {
    const tasks = new Map<string, TrackedSystemTask>();
    const acknowledged = new Set<string>();
    const notifications: Parameters<typeof applySystemTaskChunk>[0]['notifications'] = [];
    if (prior === 'acknowledged') acknowledged.add('shellB');
    if (prior === 'tracked running') {
      tasks.set('shellB', { taskId: 'shellB', description: 'sleep 300', taskType: 'local_bash', status: 'running', startedAt: 1, isBackgrounded: true, toolCount: 0, tokenCount: 0, durationMs: 0 });
    }
    if (prior === 'tracked terminal') {
      tasks.set('shellB', { taskId: 'shellB', description: 'sleep 300', taskType: 'local_bash', status: 'completed', startedAt: 1, isBackgrounded: true, terminalNotified: true, summary: 'first', toolCount: 0, tokenCount: 0, durationMs: 0 });
    }
    const adopted = adoptAcknowledgedLaunch({ subtype: event.subtype, chunk: { task_id: 'shellB', ...event.chunk }, tasks, acknowledged });
    applySystemTaskChunk({ subtype: event.subtype, chunk: adopted.chunk, tasks, draining, graceExpired: false, notifications });
    const task = tasks.get('shellB');
    const after: After = acknowledged.has('shellB') ? 'acknowledged'
      : task?.status === 'running' ? 'running'
        : task ? 'terminal' : 'neither';
    return { after, task, notifications };
  }

  for (const draining of [false, true]) {
    for (const event of events) {
      it(`${event.name}${draining ? ' while draining' : ''}`, () => {
        const ends = draining ? event.terminal.draining : event.terminal.idle;
        for (const prior of ['acknowledged', 'tracked running'] as const) {
          const { after, task, notifications } = run(prior, event, draining);
          expect(after, `${prior} -> ${after}`).toBe(ends ? 'terminal' : 'running');
          // The acknowledgement is evidence of backgrounding, kept through every event.
          expect(task?.isBackgrounded).toBe(true);
          if (event.subtype === 'task_notification') expect(notifications).toHaveLength(1);
        }
        // Terminal is absorbing, and a recorded result is neither rewritten nor recorded again (V1-21).
        const ended = run('tracked terminal', event, draining);
        expect(ended.after).toBe('terminal');
        expect(ended.task?.status).toBe('completed');
        expect(ended.task?.summary).toBe('first');
        expect(ended.notifications).toHaveLength(0);
        // Never acknowledged or tracked: only a start opens a running entry; a
        // notification leaves an ended one with its result held, nothing else changes.
        const unknown = run('unknown', event, draining);
        expect(unknown.after).toBe(event.subtype === 'task_started' ? 'running'
          : event.subtype === 'task_notification' ? 'terminal' : 'neither');
        expect(unknown.notifications).toHaveLength(0);
      });
    }
  }
});

describe('an ended task stays ended (V1-21)', () => {
  const shell = (fields: Partial<TrackedSystemTask>): TrackedSystemTask => ({ taskId: 'shellB', description: 'sleep 300', taskType: 'local_bash', status: 'running', startedAt: 1, isBackgrounded: true, toolCount: 0, tokenCount: 0, durationMs: 0, ...fields });
  const apply = (tasks: Map<string, TrackedSystemTask>, notifications: Parameters<typeof applySystemTaskChunk>[0]['notifications'], subtype: string, chunk: Record<string, unknown>) =>
    applySystemTaskChunk({ subtype, chunk: { task_id: 'shellB', ...chunk }, tasks, draining: false, graceExpired: false, notifications });

  it('records the notification of a task that ended without one, with the notification\'s status, once', () => {
    for (const ended of [shell({ status: 'stopped' }), shell({ status: 'completed' })]) {
      const tasks = new Map([['shellB', ended]]);
      const notifications: Parameters<typeof applySystemTaskChunk>[0]['notifications'] = [];
      apply(tasks, notifications, 'task_notification', { status: 'completed', summary: 'done' });
      apply(tasks, notifications, 'task_notification', { status: 'failed', summary: 'again' });
      apply(tasks, notifications, 'task_started', { task_type: 'local_bash' });
      expect(notifications.map((n) => [n.status, n.summary])).toEqual([['completed', 'done']]);
      expect(tasks.get('shellB')?.status).toBe('completed');
    }
  });

  it('holds the result of a notification for an unseen task until its acknowledgement, and never runs it', () => {
    const tasks = new Map<string, TrackedSystemTask>();
    const notifications: Parameters<typeof applySystemTaskChunk>[0]['notifications'] = [];
    apply(tasks, notifications, 'task_notification', { status: 'completed', summary: 'done' });
    apply(tasks, notifications, 'task_started', { task_type: 'local_bash' });
    apply(tasks, notifications, 'task_updated', { patch: { status: 'running' } });
    expect(tasks.get('shellB')?.status).toBe('completed');
    expect(notifications).toHaveLength(0);
    recordBackgroundEvidence(tasks.get('shellB')!, notifications);
    recordBackgroundEvidence(tasks.get('shellB')!, notifications);
    expect(notifications.map((n) => n.summary)).toEqual(['done']);
  });

  // V1-22: each carrier of background evidence releases a held result once and
  // leaves the ended status alone.
  const carriers: Array<[string, (tasks: Map<string, TrackedSystemTask>, n: Parameters<typeof applySystemTaskChunk>[0]['notifications']) => void]> = [
    ['task_started with is_backgrounded', (tasks, n) => apply(tasks, n, 'task_started', { task_type: 'local_bash', is_backgrounded: true })],
    ['backgrounding patch', (tasks, n) => apply(tasks, n, 'task_updated', { patch: { is_backgrounded: true } })],
    ['backgrounding patch with a running status', (tasks, n) => apply(tasks, n, 'task_updated', { patch: { is_backgrounded: true, status: 'running' } })],
    ['launch acknowledgement', (tasks, n) => recordBackgroundEvidence(tasks.get('shellB')!, n)],
  ];
  for (const [name, carry] of carriers) {
    it(`releases a held result once on a ${name}`, () => {
      const tasks = new Map<string, TrackedSystemTask>();
      const notifications: Parameters<typeof applySystemTaskChunk>[0]['notifications'] = [];
      apply(tasks, notifications, 'task_notification', { status: 'failed', summary: 'done' });
      carry(tasks, notifications);
      carry(tasks, notifications);
      expect(notifications.map((n) => [n.status, n.summary])).toEqual([['failed', 'done']]);
      // Evidence from any other carrier afterwards does not release it again.
      for (const [, other] of carriers) other(tasks, notifications);
      expect(notifications).toHaveLength(1);
      expect(tasks.get('shellB')?.status).toBe('failed');
    });
  }

  it('keeps a held result on a start that does not say it was backgrounded', () => {
    const tasks = new Map<string, TrackedSystemTask>();
    const notifications: Parameters<typeof applySystemTaskChunk>[0]['notifications'] = [];
    apply(tasks, notifications, 'task_notification', { status: 'completed', summary: 'done' });
    apply(tasks, notifications, 'task_started', { task_type: 'local_bash', is_backgrounded: false });
    apply(tasks, notifications, 'task_updated', { patch: { status: 'running' } });
    expect(notifications).toHaveLength(0);
    expect(tasks.get('shellB')?.pendingTerminalNotification?.summary).toBe('done');
  });
});
