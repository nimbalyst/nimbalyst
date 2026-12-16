/**
 * Question forms that never appear (#2126, #2085, #1915, #1442).
 *
 * 1. Both widgets returned before their hooks when `providerToolCallId` was
 *    missing, so a row whose id came and went between renders changed the
 *    hook order and React threw, taking the form down with it.
 * 2. The form was drawn only from the transcript row. A prompt main is
 *    waiting on must reach a form even when that row has not loaded.
 */

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { Provider as JotaiProvider } from 'jotai';
import { store } from '../../../../../store/store';
import { setInteractiveWidgetHost } from '../../../../../store/atoms/interactiveWidgetHost';
import { clearAskUserQuestionDraft } from '../../../../../store/atoms/askUserQuestionDraft';
import { clearRequestUserInputDraft } from '../../../../../store/atoms/requestUserInputDraft';
import { AskUserQuestionWidget } from '../AskUserQuestionWidget';
import { RequestUserInputWidget } from '../RequestUserInputWidget';
import {
  PendingQuestionFallback,
  orphanedQuestionPrompts,
  type PendingQuestionPrompt,
} from '../PendingQuestionFallback';
import { ToolWidgetErrorBoundary } from '../ToolWidgetErrorBoundary';
import { throwUnlessAnswerAccepted, type InteractiveWidgetHost } from '../InteractiveWidgetHost';
import { questionSubmissionAtom } from '../questionSubmission';

const SESSION_ID = 'session-2126';

const ASK_ARGS = {
  questions: [
    {
      question: 'Which color?',
      header: 'Color',
      multiSelect: false,
      options: [
        { label: 'Red', description: '' },
        { label: 'Blue', description: '' },
      ],
    },
  ],
};

const FORM_ARGS = {
  title: 'Pick one',
  fields: [{ type: 'confirm', id: 'ok', label: 'Proceed?', defaultValue: true }],
};

function toolMessage(name: string, id: string | undefined, args: unknown) {
  return {
    type: 'tool_call',
    toolCall: { toolName: name, providerToolCallId: id, arguments: args, status: 'running' },
  } as any;
}

let host: {
  askUserQuestionSubmit: ReturnType<typeof vi.fn>;
  askUserQuestionCancel: ReturnType<typeof vi.fn>;
  requestUserInputSubmit: ReturnType<typeof vi.fn>;
  requestUserInputCancel: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  host = {
    askUserQuestionSubmit: vi.fn().mockResolvedValue(undefined),
    askUserQuestionCancel: vi.fn().mockResolvedValue(undefined),
    requestUserInputSubmit: vi.fn().mockResolvedValue(undefined),
    requestUserInputCancel: vi.fn().mockResolvedValue(undefined),
  };
  setInteractiveWidgetHost(SESSION_ID, host as unknown as InteractiveWidgetHost);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('question widgets whose tool call id arrives on a later render', () => {
  it('AskUserQuestion: draws the form once the id arrives and the answer submits', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    clearAskUserQuestionDraft('ask-late');
    const view = render(
      <JotaiProvider store={store}>
        <AskUserQuestionWidget message={toolMessage('AskUserQuestion', undefined, ASK_ARGS)} sessionId={SESSION_ID} isExpanded onToggle={() => {}} />
      </JotaiProvider>,
    );
    expect(screen.queryByTestId('ask-user-question-widget')).toBeNull();
    view.rerender(
      <JotaiProvider store={store}>
        <AskUserQuestionWidget message={toolMessage('AskUserQuestion', 'ask-late', ASK_ARGS)} sessionId={SESSION_ID} isExpanded onToggle={() => {}} />
      </JotaiProvider>,
    );
    await act(async () => {});
    const blue = screen.getAllByTestId('ask-user-question-option').find(el => el.getAttribute('data-option-label') === 'Blue')!;
    fireEvent.click(blue.querySelector('button') ?? blue);
    await act(async () => {
      fireEvent.click(screen.getByTestId('ask-user-question-submit'));
    });
    expect(host.askUserQuestionSubmit).toHaveBeenCalledWith('ask-late', { 'Which color?': 'Blue' });
  });

  it('PromptForUserInput: draws the form once the id arrives and the answer submits', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    clearRequestUserInputDraft('form-late');
    const view = render(
      <JotaiProvider store={store}>
        <RequestUserInputWidget message={toolMessage('PromptForUserInput', undefined, FORM_ARGS)} sessionId={SESSION_ID} isExpanded onToggle={() => {}} />
      </JotaiProvider>,
    );
    expect(screen.queryByTestId('request-user-input-widget')).toBeNull();
    view.rerender(
      <JotaiProvider store={store}>
        <RequestUserInputWidget message={toolMessage('PromptForUserInput', 'form-late', FORM_ARGS)} sessionId={SESSION_ID} isExpanded onToggle={() => {}} />
      </JotaiProvider>,
    );
    await act(async () => {});
    await act(async () => {
      fireEvent.click(screen.getByTestId('request-user-input-submit'));
    });
    expect(host.requestUserInputSubmit).toHaveBeenCalledWith('form-late', { ok: { type: 'confirm', value: true } });
  });
});

describe('question widgets whose tool call id is missing on a re-render', () => {
  function renderSequence(Widget: React.FC<any>, name: string, args: unknown, ids: Array<string | undefined>) {
    const el = (id: string | undefined) => (
      <JotaiProvider store={store}>
        {/* The transcript wraps every custom widget in this boundary. */}
        <ToolWidgetErrorBoundary toolName={name}>
          <Widget message={toolMessage(name, id, args)} sessionId={SESSION_ID} isExpanded onToggle={() => {}} />
        </ToolWidgetErrorBoundary>
      </JotaiProvider>
    );
    const view = render(el(ids[0]));
    for (const id of ids.slice(1)) view.rerender(el(id));
    return { next: (id: string | undefined) => view.rerender(el(id)) };
  }

  it('AskUserQuestion: a submitted answer stays submitted when the id drops out for one render', async () => {
    clearAskUserQuestionDraft('ask-flicker');
    const view = renderSequence(AskUserQuestionWidget, 'AskUserQuestion', ASK_ARGS, ['ask-flicker']);
    await act(async () => {});
    const red = screen.getAllByTestId('ask-user-question-option').find(el => el.getAttribute('data-option-label') === 'Red')!;
    fireEvent.click(red.querySelector('button') ?? red);
    await act(async () => {
      fireEvent.click(screen.getByTestId('ask-user-question-submit'));
    });
    view.next(undefined);
    view.next('ask-flicker');
    await act(async () => {});
    expect(screen.getByTestId('ask-user-question-completed')).not.toBeNull();
    expect(screen.queryByTestId('ask-user-question-submit')).toBeNull();
    expect(host.askUserQuestionSubmit).toHaveBeenCalledTimes(1);
  });

  it('PromptForUserInput: a submitted answer stays submitted when the id drops out for one render', async () => {
    clearRequestUserInputDraft('form-flicker');
    const view = renderSequence(RequestUserInputWidget, 'PromptForUserInput', FORM_ARGS, ['form-flicker']);
    await act(async () => {});
    await act(async () => {
      fireEvent.click(screen.getByTestId('request-user-input-submit'));
    });
    view.next(undefined);
    view.next('form-flicker');
    await act(async () => {});
    expect(screen.getByTestId('request-user-input-widget').getAttribute('data-state')).toBe('completed');
    expect(screen.queryByTestId('request-user-input-submit')).toBeNull();
    expect(host.requestUserInputSubmit).toHaveBeenCalledTimes(1);
  });
});

describe('a prompt pending in main with no transcript row loaded', () => {
  const askPrompt: PendingQuestionPrompt = {
    promptId: 'ask-orphan',
    promptType: 'ask_user_question_request',
    data: { questionId: 'ask-orphan', questions: ASK_ARGS.questions },
    createdAt: 1,
  };
  const formPrompt: PendingQuestionPrompt = {
    promptId: 'form-orphan',
    promptType: 'request_user_input_request',
    data: { promptId: 'form-orphan', args: FORM_ARGS },
    createdAt: 2,
  };

  it('Codex: a draft follows the prompt from fallback to mounted row and back without a second form', async () => {
    const raw = 'exec-form';
    const id = 'nimtc|exec-form|100|1';
    const row = toolMessage('PromptForUserInput', id, FORM_ARGS);
    const prompt = { ...formPrompt, promptId: raw, data: { promptId: raw, args: FORM_ARGS } };
    const panel = (loaded: boolean, mounted: boolean) => (
      <JotaiProvider store={store}>
        {mounted && <RequestUserInputWidget message={row} sessionId={SESSION_ID} isExpanded onToggle={() => {}} />}
        <PendingQuestionFallback sessionId={SESSION_ID} prompts={[prompt]} messages={loaded ? [row] : []} />
      </JotaiProvider>
    );
    const view = render(panel(false, false));
    fireEvent.click(screen.getByTestId('request-user-input-confirm-ok-no'));
    view.rerender(panel(true, true));
    expect(screen.queryByTestId('pending-question-fallback')).toBeNull();
    expect(screen.getByTestId('request-user-input-confirm-ok-no').getAttribute('aria-checked')).toBe('true');
    view.rerender(panel(true, false));
    expect(screen.getByTestId('request-user-input-confirm-ok-no').getAttribute('aria-checked')).toBe('true');
    view.rerender(panel(true, true));
    await act(async () => { fireEvent.click(screen.getByTestId('request-user-input-submit')); });
    expect(host.requestUserInputSubmit).toHaveBeenCalledWith(id, { ok: { type: 'confirm', value: false } });
    view.rerender(panel(true, false));
    expect(screen.queryByTestId('request-user-input-submit')).toBeNull();
    expect(host.requestUserInputSubmit).toHaveBeenCalledTimes(1);
  });

  it('Codex: a mounted AskUserQuestion suppresses only its own session’s fallback', async () => {
    const raw = 'call_ask/1';
    const row = toolMessage('AskUserQuestion', 'nimtc|call_ask%2F1|101|2', ASK_ARGS);
    const prompt = { ...askPrompt, promptId: raw, data: { questionId: raw, questions: ASK_ARGS.questions } };
    const panel = (rowSession: string) => (
      <JotaiProvider store={store}>
        <AskUserQuestionWidget message={row} sessionId={rowSession} isExpanded onToggle={() => {}} />
        <PendingQuestionFallback sessionId={SESSION_ID} prompts={[prompt]} messages={rowSession === SESSION_ID ? [row] : []} />
      </JotaiProvider>
    );
    const view = render(panel('another-session'));
    const fallback = screen.getByTestId('pending-question-fallback');
    const blue = fallback.querySelector('[data-option-label="Blue"]')!;
    fireEvent.click(blue.querySelector('button') ?? blue);
    view.rerender(panel(SESSION_ID));
    expect(screen.queryByTestId('pending-question-fallback')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('ask-user-question-submit')); });
    expect(host.askUserQuestionSubmit).toHaveBeenCalledWith(row.toolCall.providerToolCallId, { 'Which color?': 'Blue' });
    expect(host.askUserQuestionSubmit).toHaveBeenCalledTimes(1);
  });

  it('a superseded Codex row cannot hide a new question that reuses the raw item id', () => {
    const old = toolMessage('AskUserQuestion', 'nimtc|item_0|100|1', ASK_ARGS);
    const prompt = { ...askPrompt, promptId: 'item_0', data: { questionId: 'item_0', questions: ASK_ARGS.questions } };
    render(
      <JotaiProvider store={store}>
        <AskUserQuestionWidget message={old} sessionId={SESSION_ID} isExpanded superseded onToggle={() => {}} />
        <PendingQuestionFallback sessionId={SESSION_ID} prompts={[prompt]} messages={[old]} />
      </JotaiProvider>,
    );
    expect(screen.getByTestId('pending-question-fallback').contains(screen.getByTestId('ask-user-question-submit'))).toBe(true);
  });

  it('only prompts no row widget is showing are orphaned, and other prompt kinds are ignored', () => {
    const permission: PendingQuestionPrompt = { promptId: 'perm', promptType: 'permission_request', data: {}, createdAt: 3 };
    const mounted = new Set(['ask-orphan']);
    expect(orphanedQuestionPrompts([askPrompt, formPrompt, permission], id => mounted.has(id)).map(m => m.toolCall?.providerToolCallId))
      .toEqual(['form-orphan']);
  });

  it('becomes an answerable form', async () => {
    clearAskUserQuestionDraft('ask-orphan');
    clearRequestUserInputDraft('form-orphan');
    render(
      <JotaiProvider store={store}>
        <PendingQuestionFallback sessionId={SESSION_ID} prompts={[askPrompt, formPrompt]} messages={[]} />
      </JotaiProvider>,
    );
    await act(async () => {});
    const red = screen.getAllByTestId('ask-user-question-option').find(el => el.getAttribute('data-option-label') === 'Red')!;
    fireEvent.click(red.querySelector('button') ?? red);
    await act(async () => {
      fireEvent.click(screen.getByTestId('ask-user-question-submit'));
    });
    expect(host.askUserQuestionSubmit).toHaveBeenCalledWith('ask-orphan', { 'Which color?': 'Red' });
    await act(async () => {
      fireEvent.click(screen.getByTestId('request-user-input-submit'));
    });
    expect(host.requestUserInputSubmit).toHaveBeenCalledWith('form-orphan', { ok: { type: 'confirm', value: true } });
  });

  it('logs one line naming the session and tool call when no widget mounts for a pending prompt', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    clearAskUserQuestionDraft('ask-orphan');
    // The row exists, so no fallback is drawn, but nothing mounts a widget for it
    // (as when the row is filtered or virtualised away while the prompt waits).
    const rows = [toolMessage('AskUserQuestion', 'ask-orphan', ASK_ARGS)];
    const view = render(
      <JotaiProvider store={store}>
        <PendingQuestionFallback sessionId={SESSION_ID} prompts={[askPrompt]} messages={rows} />
      </JotaiProvider>,
    );
    await act(async () => { vi.advanceTimersByTime(10_000); });
    view.rerender(
      <JotaiProvider store={store}>
        <PendingQuestionFallback sessionId={SESSION_ID} prompts={[{ ...askPrompt }]} messages={[...rows]} />
      </JotaiProvider>,
    );
    await act(async () => { vi.advanceTimersByTime(10_000); });
    const lines = warn.mock.calls.filter(args => String(args[0]).includes('no question widget mounted'));
    expect(lines).toHaveLength(1);
    expect(String(lines[0][0])).toContain(SESSION_ID);
    expect(String(lines[0][0])).toContain('ask-orphan');
  });
});

// #2126 review V3-02: submitted state lived in component state, so the row
// widget that takes over from the fallback (or a second panel) showed an
// answerable form for a prompt that was already answered.
describe('a prompt answered in one widget instance', () => {
  it('AskUserQuestion: the row widget mounted after the fallback submitted shows submitted and cannot submit', async () => {
    clearAskUserQuestionDraft('ask-handover');
    const prompt: PendingQuestionPrompt = {
      promptId: 'ask-handover',
      promptType: 'ask_user_question_request',
      data: { questions: ASK_ARGS.questions },
    };
    const fallback = render(
      <JotaiProvider store={store}>
        <PendingQuestionFallback sessionId={SESSION_ID} prompts={[prompt]} messages={[]} />
      </JotaiProvider>,
    );
    await act(async () => {});
    const red = screen.getAllByTestId('ask-user-question-option').find(el => el.getAttribute('data-option-label') === 'Red')!;
    fireEvent.click(red.querySelector('button') ?? red);
    await act(async () => {
      fireEvent.click(screen.getByTestId('ask-user-question-submit'));
    });
    fallback.unmount();

    render(
      <JotaiProvider store={store}>
        <AskUserQuestionWidget message={toolMessage('AskUserQuestion', 'ask-handover', ASK_ARGS)} sessionId={SESSION_ID} isExpanded onToggle={() => {}} />
      </JotaiProvider>,
    );
    await act(async () => {});
    expect(screen.getByTestId('ask-user-question-completed')).not.toBeNull();
    expect(screen.queryByTestId('ask-user-question-submit')).toBeNull();
    expect(host.askUserQuestionSubmit).toHaveBeenCalledTimes(1);
  });

  it('PromptForUserInput: a second panel on the same prompt shows submitted and cannot submit', async () => {
    clearRequestUserInputDraft('form-two-panels');
    const panel = () => (
      <JotaiProvider store={store}>
        <RequestUserInputWidget message={toolMessage('PromptForUserInput', 'form-two-panels', FORM_ARGS)} sessionId={SESSION_ID} isExpanded onToggle={() => {}} />
      </JotaiProvider>
    );
    const first = render(panel());
    await act(async () => {});
    await act(async () => {
      fireEvent.click(screen.getByTestId('request-user-input-submit'));
    });
    first.unmount();
    render(panel());
    await act(async () => {});
    expect(screen.getByTestId('request-user-input-widget').getAttribute('data-state')).toBe('completed');
    expect(screen.queryByTestId('request-user-input-submit')).toBeNull();
    expect(host.requestUserInputSubmit).toHaveBeenCalledTimes(1);
  });
});

// #2126 review V3-08: the form says "submitted" only after main accepted the
// answer. A refused or failed answer leaves it answerable, draft intact, with
// the error shown, in the row widget, the fallback and after a remount.
describe('an answer main did not accept', () => {
  const pick = (label: string) => {
    const option = screen.getAllByTestId('ask-user-question-option').find(el => el.getAttribute('data-option-label') === label)!;
    fireEvent.click(option.querySelector('button') ?? option);
  };
  const selected = (label: string) =>
    screen.getAllByTestId('ask-user-question-option').find(el => el.getAttribute('data-option-label') === label)!.getAttribute('data-selected');

  it('AskUserQuestion row widget: stays answerable with the draft and the error, also after a remount', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    clearAskUserQuestionDraft('ask-refused');
    host.askUserQuestionSubmit.mockRejectedValueOnce(new Error('This form is already closed.'));
    const row = () => (
      <JotaiProvider store={store}>
        <AskUserQuestionWidget message={toolMessage('AskUserQuestion', 'ask-refused', ASK_ARGS)} sessionId={SESSION_ID} isExpanded onToggle={() => {}} />
      </JotaiProvider>
    );
    const first = render(row());
    await act(async () => {});
    pick('Blue');
    await act(async () => {
      fireEvent.click(screen.getByTestId('ask-user-question-submit'));
    });
    expect(screen.getByTestId('ask-user-question-error').textContent).toContain('already closed');
    expect(screen.queryByTestId('ask-user-question-completed')).toBeNull();
    expect(selected('Blue')).toBe('true');
    first.unmount();
    render(row());
    await act(async () => {});
    expect(screen.getByTestId('ask-user-question-submit')).not.toBeNull();
    expect(selected('Blue')).toBe('true');
    await act(async () => {
      fireEvent.click(screen.getByTestId('ask-user-question-submit'));
    });
    expect(host.askUserQuestionSubmit).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('ask-user-question-completed')).not.toBeNull();
  });

  it('fallback form: a refused PromptForUserInput answer stays answerable with the error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    clearRequestUserInputDraft('form-refused');
    host.requestUserInputSubmit.mockRejectedValueOnce(new Error('The answer could not be saved.'));
    render(
      <JotaiProvider store={store}>
        <PendingQuestionFallback
          sessionId={SESSION_ID}
          prompts={[{ promptId: 'form-refused', promptType: 'request_user_input_request', data: { args: FORM_ARGS } }]}
          messages={[]}
        />
      </JotaiProvider>,
    );
    await act(async () => {});
    await act(async () => {
      fireEvent.click(screen.getByTestId('request-user-input-submit'));
    });
    expect(screen.getByTestId('request-user-input-error').textContent).toContain('could not be saved');
    expect(screen.getByTestId('request-user-input-widget').getAttribute('data-state')).not.toBe('completed');
    expect(screen.getByTestId('request-user-input-submit')).not.toBeNull();
  });

  it('a cancel that throws leaves the form answerable', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    clearAskUserQuestionDraft('ask-cancel-throws');
    host.askUserQuestionCancel.mockRejectedValueOnce(new Error('IPC failed'));
    render(
      <JotaiProvider store={store}>
        <AskUserQuestionWidget message={toolMessage('AskUserQuestion', 'ask-cancel-throws', ASK_ARGS)} sessionId={SESSION_ID} isExpanded onToggle={() => {}} />
      </JotaiProvider>,
    );
    await act(async () => {});
    await act(async () => {
      fireEvent.click(screen.getByTestId('ask-user-question-cancel'));
    });
    expect(screen.queryByTestId('ask-user-question-cancelled')).toBeNull();
    expect(screen.getByTestId('ask-user-question-submit')).not.toBeNull();
    expect(screen.getByTestId('ask-user-question-error').textContent).toContain('IPC failed');
  });

  it('a row that carries its result holds no shared submission entry, however often it re-renders', async () => {
    clearAskUserQuestionDraft('q-retire');
    const row = (result?: string) => (
      <JotaiProvider store={store}>
        <AskUserQuestionWidget
          message={{ type: 'tool_call', toolCall: { toolName: 'AskUserQuestion', providerToolCallId: 'q-retire', arguments: ASK_ARGS, status: result ? 'completed' : 'running', result } } as any}
          sessionId={SESSION_ID}
          isExpanded
          onToggle={() => {}}
        />
      </JotaiProvider>
    );
    const view = render(row());
    await act(async () => {});
    expect([...questionSubmissionAtom.getParams()]).toContain('q-retire');

    const answered = JSON.stringify({ answers: { 'Which color?': 'Red' } });
    view.rerender(row(answered));
    await act(async () => {});
    view.rerender(row(answered));
    await act(async () => {});
    expect([...questionSubmissionAtom.getParams()]).not.toContain('q-retire');
  });

  it('the host resolves on success or already answered, and throws on any other failure', () => {
    expect(() => throwUnlessAnswerAccepted({ success: true })).not.toThrow();
    expect(() => throwUnlessAnswerAccepted({ success: false, alreadyAnswered: true, error: 'x' })).not.toThrow();
    expect(() => throwUnlessAnswerAccepted({ success: false, error: 'This form is already closed.' })).toThrow('already closed');
  });
});
