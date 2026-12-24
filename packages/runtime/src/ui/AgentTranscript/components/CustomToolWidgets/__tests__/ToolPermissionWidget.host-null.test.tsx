/**
 * Regression test for issue #276.
 *
 * Before: when `useAtomValue(interactiveWidgetHostAtom(sessionId))` captured
 * a null host (transient state during SessionTranscript's effect re-run, or
 * a session view that hadn't installed a host yet), ToolPermissionWidget
 * returned an early non-interactive shell at the "host is null" branch.
 * The user saw "Waiting..." with no Allow/Deny/Cancel buttons and was
 * stuck indefinitely. benv-nti reported 10+ minutes stuck on v0.58.21 for
 * a `gh api repos/.../contents/...` permission request.
 *
 * After: the widget renders the full interactive UI even when host is null.
 * A visible "Reconnecting to permission backend" note is shown so the user
 * has a clue, and the buttons stay clickable; the click handlers fall back
 * to getInteractiveWidgetHost(sessionId) for a fresh imperative read at
 * click time.
 */

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Provider as JotaiProvider } from 'jotai';
import { store } from '../../../../../store/store';
import { setInteractiveWidgetHost } from '../../../../../store/atoms/interactiveWidgetHost';
import { InteractivePromptWidget } from '../../InteractivePromptWidget';
import { ToolPermissionWidget } from '../ToolPermissionWidget';
import type { InteractiveWidgetHost } from '../InteractiveWidgetHost';

// Wrap renders in a Jotai Provider bound to the same singleton store that
// setInteractiveWidgetHost writes to, otherwise the widget reads from
// Jotai's default store and never sees the test setup.
function renderWithStore(ui: React.ReactElement) {
  return render(<JotaiProvider store={store}>{ui}</JotaiProvider>);
}

function makeMessage(overrides: Record<string, unknown> = {}) {
  return {
    toolCall: {
      providerToolCallId: 'tool-call-1',
      arguments: {
        requestId: 'req-stuck-on-gh-api',
        toolName: 'Bash',
        rawCommand: 'gh api repos/dotnet/skills/contents/plugins/dotnet-upgrade',
        pattern: 'Bash(gh api:*)',
        patternDisplayName: 'gh api commands',
        isDestructive: false,
        warnings: [],
        workspacePath: '/tmp/workspace',
      },
      result: null,
      ...overrides,
    },
  } as any;
}

function makeFakeHost(): InteractiveWidgetHost {
  return {
    toolPermissionSubmit: vi.fn().mockResolvedValue(undefined),
  } as unknown as InteractiveWidgetHost;
}

// jsdom has no layout or window activation. Model a foreground window with the
// middle of the Deny button exposed, unless the test explicitly covers it.
function mockPermissionViewport() {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    { left: 10, top: 10, width: 60, height: 28 } as DOMRect,
  );
  const hitTest = vi.fn(() => Array.from(document.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Deny') ?? null);
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hitTest });
  return hitTest;
}

describe('ToolPermissionWidget — host-null regression (#276)', () => {
  const sessionId = 'session-stuck';

  beforeEach(() => {
    setInteractiveWidgetHost(sessionId, null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(document, 'elementFromPoint');
  });

  describe.each(['tool', 'interactive'] as const)('%s permission focus', kind => {
    function renderPermission(id: string) {
      const message = makeMessage();
      const args = Object.assign(message.toolCall.arguments, { requestId: id, defaultToNo: true });
      return renderWithStore(kind === 'tool'
        ? <ToolPermissionWidget message={message} sessionId={sessionId} isExpanded={false} onToggle={() => {}} />
        : <InteractivePromptWidget promptType="permission_request" content={{ ...args, type: 'permission_request', status: 'pending', timestamp: 1 }} onSubmitResponse={vi.fn()} />);
    }

    it('focuses a visible new Deny without scrolling, once across virtual remounts', () => {
      mockPermissionViewport();
      const focus = vi.spyOn(HTMLElement.prototype, 'focus');
      const id = kind + '-new';
      const view = renderPermission(id);
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Deny' }));
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
      view.unmount();
      focus.mockClear();
      renderPermission(id);
      expect(focus).not.toHaveBeenCalled();
    });

    it.each(['editing', 'covered', 'inactive'] as const)('preserves focus when %s and never retries on remount', reason => {
      const hitTest = mockPermissionViewport();
      const composer = render(<textarea aria-label="composer" />).getByRole('textbox') as HTMLTextAreaElement;
      if (reason === 'editing') composer.focus();
      if (reason === 'covered') hitTest.mockReturnValue(null);
      if (reason === 'inactive') vi.mocked(document.hasFocus).mockReturnValue(false);
      const initialFocus = document.activeElement;
      const id = kind + '-' + reason;
      const view = renderPermission(id);
      expect(document.activeElement).toBe(initialFocus);
      view.unmount();
      composer.blur();
      vi.mocked(document.hasFocus).mockReturnValue(true);
      hitTest.mockImplementation(() => screen.getByRole('button', { name: 'Deny' }) as HTMLButtonElement);
      renderPermission(id);
      expect(document.activeElement).toBe(document.body);
    });
  });

  it('shows a timed-out request as expired with nothing to answer (#1987)', () => {
    setInteractiveWidgetHost(sessionId, makeFakeHost());
    const message = makeMessage({ result: JSON.stringify({ decision: 'deny', scope: 'once', expired: true, reason: 'timeout' }) });
    renderWithStore(<ToolPermissionWidget message={message} sessionId={sessionId} isExpanded={false} onToggle={() => {}} />);
    expect(screen.getByTestId('tool-permission-widget').getAttribute('data-state')).toBe('expired');
    expect(screen.queryByTestId('tool-permission-allow-once')).toBeNull();
    expect(screen.queryByTestId('tool-permission-deny')).toBeNull();
  });

  it('starts a constrained request on deny and offers only one-call approval', async () => {
    mockPermissionViewport();
    const host = makeFakeHost();
    setInteractiveWidgetHost(sessionId, host);
    const message = makeMessage();
    Object.assign(message.toolCall.arguments, { requestId: 'constrained-once', defaultToNo: true, suppressAlwaysAllowRule: true });
    renderWithStore(<ToolPermissionWidget message={message} sessionId={sessionId} isExpanded={false} onToggle={() => {}} />);
    expect(document.activeElement).toBe(screen.getByTestId('tool-permission-deny'));
    expect(screen.queryByTestId('tool-permission-allow-session')).toBeNull();
    expect(screen.queryByTestId('tool-permission-allow-always')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByTestId('tool-permission-allow-once'));
    });
    expect(host.toolPermissionSubmit).toHaveBeenCalledWith('constrained-once', { decision: 'allow', scope: 'once' });
  });

  it('renders the action buttons even when host is null', () => {
    setInteractiveWidgetHost(sessionId, null);

    renderWithStore(
      <ToolPermissionWidget
        message={makeMessage()}
        sessionId={sessionId}
        isExpanded={false}
        onToggle={() => {}}
      />,
    );

    // Before the fix, the widget short-circuited to a Waiting-only shell.
    // The fix means we should see all four interactive buttons even
    // without a host installed.
    screen.getByTestId('tool-permission-deny');
    screen.getByTestId('tool-permission-allow-once');
    screen.getByTestId('tool-permission-allow-session');
    screen.getByTestId('tool-permission-allow-always');
  });

  it('shows a "Reconnecting to permission backend" note when host is null', () => {
    setInteractiveWidgetHost(sessionId, null);

    renderWithStore(
      <ToolPermissionWidget
        message={makeMessage()}
        sessionId={sessionId}
        isExpanded={false}
        onToggle={() => {}}
      />,
    );

    screen.getByTestId('tool-permission-host-reconnecting');
  });

  it('hides the reconnecting note once a host is installed', () => {
    setInteractiveWidgetHost(sessionId, makeFakeHost());

    renderWithStore(
      <ToolPermissionWidget
        message={makeMessage()}
        sessionId={sessionId}
        isExpanded={false}
        onToggle={() => {}}
      />,
    );

    expect(screen.queryByTestId('tool-permission-host-reconnecting')).toBeNull();
    screen.getByTestId('tool-permission-deny');
  });

  it('does not regress the no-toolCall guard', () => {
    setInteractiveWidgetHost(sessionId, null);

    const { container } = renderWithStore(
      <ToolPermissionWidget
        message={{ toolCall: null } as any}
        sessionId={sessionId}
        isExpanded={false}
        onToggle={() => {}}
      />,
    );

    // Widget returns null when there's no tool call to render
    expect(container.firstChild).toBeNull();
  });
});
