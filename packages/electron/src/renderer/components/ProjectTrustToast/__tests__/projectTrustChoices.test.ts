// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_PROJECT_TRUST_CHOICE,
  getProjectTrustChoice,
  getProjectTrustPresentation,
  getProjectTrustSettings,
  persistProjectTrustChoice,
  type PersistedProjectTrustSettings,
  type ProjectTrustPresentation,
  type ProjectTrustChoice,
} from '../projectTrustChoices';
import { store } from '@nimbalyst/runtime/store';
import { decideSendGate, ensureTrustBeforeSend, reevaluateHeldTrustRequest, sendThroughTrustGate, trustGateRequestAtom, type RendererTrustState } from '../trustGate';

const CASES: Array<{
  choice: ProjectTrustChoice;
  settings: PersistedProjectTrustSettings;
  presentation: ProjectTrustPresentation;
}> = [
  {
    choice: 'agent-verified',
    settings: { permissionMode: 'bypass-all', allowAllUsesClassifier: true },
    presentation: {
      choice: 'agent-verified',
      label: 'Agent-verified',
      description:
        'Works without interrupting you. Claude Agent and Codex check each action and pause risky ones, like deploys and destructive commands, for your OK. Other agents run actions without checks.',
      icon: 'verified_user',
      severity: 'primary',
    },
  },
  {
    choice: 'allow-everything',
    settings: { permissionMode: 'bypass-all', allowAllUsesClassifier: false },
    presentation: {
      choice: 'allow-everything',
      label: 'Allow everything',
      description:
        'No prompts, no checks — every action runs immediately. For projects you fully trust.',
      icon: 'warning',
      severity: 'warning',
    },
  },
  {
    choice: 'allow-edits-only',
    settings: { permissionMode: 'allow-all', allowAllUsesClassifier: false },
    presentation: {
      choice: 'allow-edits-only',
      label: 'Allow edits only',
      description:
        'File edits run automatically; shell commands and web requests ask first.',
      icon: 'edit_note',
      severity: 'neutral',
    },
  },
  {
    choice: 'ask-every-time',
    settings: { permissionMode: 'ask', allowAllUsesClassifier: false },
    presentation: {
      choice: 'ask-every-time',
      label: 'Ask every time',
      description:
        'Approve each action before it runs. Your approvals are remembered.',
      icon: 'rule',
      severity: 'neutral',
    },
  },
];

describe('project trust choices', () => {
  it('defaults first-launch setup to Agent-verified', () => {
    expect(DEFAULT_PROJECT_TRUST_CHOICE).toBe('agent-verified');
  });

  it.each(CASES)(
    'maps $choice to persisted permission settings',
    ({ choice, settings }) => {
      expect(getProjectTrustSettings(choice)).toEqual(settings);
    }
  );

  it.each(CASES)(
    'maps persisted permission settings back to $choice',
    ({ choice, settings }) => {
      expect(
        getProjectTrustChoice(
          settings.permissionMode,
          settings.allowAllUsesClassifier
        )
      ).toBe(choice);
    }
  );

  it.each(CASES)(
    'selects the $choice label, icon, description, and severity',
    ({ settings, presentation }) => {
      expect(
        getProjectTrustPresentation(
          settings.permissionMode,
          settings.allowAllUsesClassifier
        )
      ).toEqual(presentation);
    }
  );

  it.each(CASES)(
    'persists $choice through both existing permission IPC channels',
    async ({ choice, settings }) => {
      const invoke = vi.fn(async () => undefined);

      await expect(
        persistProjectTrustChoice(invoke, '/projects/acme', choice)
      ).resolves.toEqual(settings);
      expect(invoke.mock.calls).toEqual([
        [
          'permissions:setPermissionMode',
          '/projects/acme',
          settings.permissionMode,
        ],
        [
          'permissions:setAllowAllUsesClassifier',
          '/projects/acme',
          settings.allowAllUsesClassifier,
        ],
      ]);
    }
  );
});

describe('trust send gate', () => {
  const base: RendererTrustState = {
    permissionMode: 'bypass-all',
    allowAllUsesClassifier: true,
    trustSource: 'user',
    neverConfigured: false,
    hasOwnConfiguration: false,
  };

  it('holds an agent with no checker for one click when trust came from the default', () => {
    const state = { ...base, trustSource: 'default' as const };
    expect(decideSendGate(state, 'opencode')).toBe('unchecked_agent');
    expect(decideSendGate(state, 'claude-code-cli')).toBe('unchecked_agent');
    // Claude Agent and Codex check actions themselves.
    expect(decideSendGate(state, 'claude-code')).toBe('send');
    expect(decideSendGate(state, 'openai-codex')).toBe('send');
  });

  it('leaves an explicit user choice exactly as before on every agent', () => {
    for (const provider of ['opencode', 'copilot-cli', 'grok-build', 'claude-code', 'openai-codex']) {
      expect(decideSendGate(base, provider)).toBe('send');
    }
    // An untrusted (revoked) folder sends as it always did: the agent's tools are denied.
    expect(decideSendGate({ ...base, permissionMode: null, neverConfigured: false }, 'claude-code')).toBe('send');
  });

  it('holds the first send in a never-configured folder that has its own configuration', () => {
    expect(decideSendGate({ ...base, permissionMode: null, neverConfigured: true, hasOwnConfiguration: true }, 'claude-code')).toBe('needs_click');
  });

  it('never gates chat models, which run no tools', () => {
    expect(decideSendGate({ ...base, permissionMode: null, neverConfigured: true }, 'claude')).toBe('send');
  });

  it('keeps the message until the click, then lets it go', async () => {
    const invoke = vi.fn(async () => ({ ...base, permissionMode: null, neverConfigured: true, hasOwnConfiguration: true }));
    const pending = ensureTrustBeforeSend('/ws', 'claude-code', invoke);
    await Promise.resolve();
    await Promise.resolve();
    const request = store.get(trustGateRequestAtom);
    expect(request).toMatchObject({ workspacePath: '/ws', kind: 'needs_click' });
    request!.resolve(true);
    await expect(pending).resolves.toBe(true);
    expect(store.get(trustGateRequestAtom)).toBeNull();
  });

  it('sends as before when the trust state cannot be read', async () => {
    const invoke = vi.fn(async () => { throw new Error('no handler'); });
    await expect(ensureTrustBeforeSend('/ws', 'opencode', invoke)).resolves.toBe(true);
  });
});

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

const NEEDS_CLICK: RendererTrustState = {
  permissionMode: null,
  allowAllUsesClassifier: false,
  trustSource: 'user',
  neverConfigured: true,
  hasOwnConfiguration: true,
};

describe('V1-2: a held send sends the composer as it is when released', () => {
  interface Snapshot { provider: string; prompt: string; model: string }

  function composer(initial: Snapshot) {
    let current: Snapshot | null = initial;
    return {
      set(next: Snapshot | null) { current = next; },
      read: () => (current && current.prompt.trim() ? { ...current } : null),
    };
  }

  it('sends the edited draft, not the one captured at the press', async () => {
    const draft = composer({ provider: 'claude-code', prompt: 'A', model: 'claude-code:opus' });
    const sent: Snapshot[] = [];
    const invoke = vi.fn(async () => NEEDS_CLICK);
    const pending = sendThroughTrustGate({
      workspacePath: '/ws', inFlight: { current: false }, read: draft.read, send: async (s) => { sent.push(s); }, invoke,
    });
    await flush();
    draft.set({ provider: 'claude-code', prompt: 'B', model: 'claude-code:sonnet' });
    store.get(trustGateRequestAtom)!.resolve(true);
    await expect(pending).resolves.toBe('sent');
    expect(sent).toEqual([{ provider: 'claude-code', prompt: 'B', model: 'claude-code:sonnet' }]);
  });

  it('sends nothing when the draft was emptied while held', async () => {
    const draft = composer({ provider: 'claude-code', prompt: 'A', model: 'm' });
    const send = vi.fn(async () => {});
    const pending = sendThroughTrustGate({ workspacePath: '/ws', inFlight: { current: false }, read: draft.read, send, invoke: vi.fn(async () => NEEDS_CLICK) });
    await flush();
    draft.set(null);
    store.get(trustGateRequestAtom)!.resolve(true);
    await expect(pending).resolves.toBe('empty');
    expect(send).not.toHaveBeenCalled();
  });

  it('a second press while held does not send twice', async () => {
    const draft = composer({ provider: 'claude-code', prompt: 'A', model: 'm' });
    const send = vi.fn(async () => {});
    const inFlight = { current: false };
    const invoke = vi.fn(async () => NEEDS_CLICK);
    const first = sendThroughTrustGate({ workspacePath: '/ws', inFlight, read: draft.read, send, invoke });
    await flush();
    const second = sendThroughTrustGate({ workspacePath: '/ws', inFlight, read: draft.read, send, invoke });
    await expect(second).resolves.toBe('busy');
    store.get(trustGateRequestAtom)!.resolve(true);
    await expect(first).resolves.toBe('sent');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps the draft when the notice is dismissed', async () => {
    const draft = composer({ provider: 'claude-code', prompt: 'A', model: 'm' });
    const send = vi.fn(async () => {});
    const inFlight = { current: false };
    const pending = sendThroughTrustGate({ workspacePath: '/ws', inFlight, read: draft.read, send, invoke: vi.fn(async () => NEEDS_CLICK) });
    await flush();
    store.get(trustGateRequestAtom)!.resolve(false);
    await expect(pending).resolves.toBe('blocked');
    expect(send).not.toHaveBeenCalled();
    expect(draft.read()?.prompt).toBe('A');
    expect(inFlight.current).toBe(false);
  });
});

describe('V1-4: a permission written while a send is held releases it', () => {
  it('releases the held send after an explicit "Don\'t trust"', async () => {
    let state: RendererTrustState = NEEDS_CLICK;
    const invoke = vi.fn(async () => state);
    const pending = ensureTrustBeforeSend('/ws', 'claude-code', invoke);
    await flush();
    expect(store.get(trustGateRequestAtom)).not.toBeNull();
    // The dialog's "Don't trust" writes an explicit, untrusted record.
    state = { ...NEEDS_CLICK, neverConfigured: false };
    await reevaluateHeldTrustRequest(invoke);
    await expect(pending).resolves.toBe(true);
    expect(store.get(trustGateRequestAtom)).toBeNull();
  });

  it('releases an unchecked-agent hold when the user chose a mode elsewhere', async () => {
    let state: RendererTrustState = { ...NEEDS_CLICK, permissionMode: 'bypass-all', trustSource: 'default', neverConfigured: false };
    const invoke = vi.fn(async () => state);
    const pending = ensureTrustBeforeSend('/ws', 'opencode', invoke);
    await flush();
    expect(store.get(trustGateRequestAtom)?.kind).toBe('unchecked_agent');
    state = { ...state, trustSource: 'user' };
    await reevaluateHeldTrustRequest(invoke);
    await expect(pending).resolves.toBe(true);
  });

  it('keeps holding when nothing explicit was written', async () => {
    const invoke = vi.fn(async () => NEEDS_CLICK);
    const pending = ensureTrustBeforeSend('/ws', 'claude-code', invoke);
    await flush();
    await reevaluateHeldTrustRequest(invoke);
    expect(store.get(trustGateRequestAtom)).not.toBeNull();
    store.get(trustGateRequestAtom)!.resolve(false);
    await expect(pending).resolves.toBe(false);
  });
});
