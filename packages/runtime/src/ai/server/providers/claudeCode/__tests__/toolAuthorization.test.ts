// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { handleToolPermissionWithService, handleToolPermissionFallback } from '../toolAuthorization';
import { generateToolPattern } from '../../../permissions/toolPermissionHelpers';

function assertZodCompliantAllow(result: { behavior: string; updatedInput?: any; message?: string }) {
  expect(result.behavior).toBe('allow');
  expect(result.updatedInput).toBeDefined();
}

function assertZodCompliantDeny(result: { behavior: string; updatedInput?: any; message?: string }) {
  expect(result.behavior).toBe('deny');
  expect(result.message).toBeDefined();
  expect(typeof result.message).toBe('string');
}

describe('handleToolPermissionWithService', () => {
  function createDeps(overrides?: any) {
    return {
      logSecurity: vi.fn(),
      logAgentMessage: vi.fn().mockResolvedValue(undefined),
      requestToolPermission: vi.fn().mockResolvedValue({ decision: 'allow' }),
      ...overrides,
    };
  }

  function createParams(overrides?: any) {
    return {
      toolName: 'Bash',
      input: { command: 'npm test' },
      options: { signal: new AbortController().signal },
      sessionId: 'test-session',
      workspacePath: '/test/workspace',
      permissionsPath: undefined,
      teammateName: undefined,
      ...overrides,
    };
  }

  describe('Zod schema compliance', () => {
    it('carries SDK prompt constraints to the durable message and permission service', async () => {
      const deps = createDeps();
      const hints = { defaultToNo: true, suppressAlwaysAllowRule: true };
      await handleToolPermissionWithService(deps, createParams({ options: { signal: new AbortController().signal, ...hints } }));
      expect(JSON.parse(deps.logAgentMessage.mock.calls[0][1]).input).toMatchObject(hints);
      expect(deps.requestToolPermission).toHaveBeenCalledWith(expect.objectContaining(hints));
    });

    it('tells the permission service when the user must decide (#1740)', async () => {
      const deps = createDeps();
      await handleToolPermissionWithService(deps, createParams({ requiresUserDecision: true }));
      expect(deps.requestToolPermission).toHaveBeenCalledWith(expect.objectContaining({ requiresUserDecision: 'escalated' }));
    });

    it('marks a PreToolUse hook ask so nothing remembered answers it (#1741)', async () => {
      const deps = createDeps();
      await handleToolPermissionWithService(deps, createParams({ options: { signal: new AbortController().signal, decisionReasonType: 'hook' } }));
      expect(deps.requestToolPermission).toHaveBeenCalledWith(expect.objectContaining({ requiresUserDecision: 'hook-ask' }));
    });

    it('allow decision includes updatedInput', async () => {
      const deps = createDeps();
      const result = await handleToolPermissionWithService(deps, createParams());
      assertZodCompliantAllow(result);
    });

    it('carries the Bash description to the durable message', async () => {
      const deps = createDeps();
      const input = { command: 'mkdir -p out && cp -R dist out/', description: 'Copy build output into out/' };
      await handleToolPermissionWithService(deps, createParams({ input }));
      expect(JSON.parse(deps.logAgentMessage.mock.calls[0][1]).input.description).toBe('Copy build output into out/');
    });

    it('deny decision includes message', async () => {
      const deps = createDeps({ requestToolPermission: vi.fn().mockResolvedValue({ decision: 'deny' }) });
      const result = await handleToolPermissionWithService(deps, createParams());
      assertZodCompliantDeny(result);
    });

    it('error path includes message', async () => {
      const deps = createDeps({
        requestToolPermission: vi.fn().mockRejectedValue(new Error('Network timeout')),
      });
      const result = await handleToolPermissionWithService(deps, createParams());
      assertZodCompliantDeny(result);
      expect(result.message).toBe('Network timeout');
    });

    // #1987: a request that timed out or whose turn ended must not read as answerable after reload.
    for (const [label, message, reason] of [['timed out', 'Permission request timed out', 'timeout'], ['aborted', 'Request aborted', 'aborted']] as const) {
      it(`persists an expired result when the request ${label}`, async () => {
        const deps = createDeps({ requestToolPermission: vi.fn().mockRejectedValue(new Error(message)) });
        const result = await handleToolPermissionWithService(deps, createParams());
        assertZodCompliantDeny(result);
        const records = deps.logAgentMessage.mock.calls.map(([, content]: [string, string]) => JSON.parse(content));
        const requestId = records[0].id;
        expect(records[1]).toMatchObject({ type: 'nimbalyst_tool_result', tool_use_id: requestId });
        expect(JSON.parse(records[1].result)).toMatchObject({ decision: 'deny', scope: 'once', expired: true, reason });
      });
    }

    it('persists nothing extra for other failures', async () => {
      const deps = createDeps({ requestToolPermission: vi.fn().mockRejectedValue(new Error('Network timeout')) });
      await handleToolPermissionWithService(deps, createParams());
      expect(deps.logAgentMessage).toHaveBeenCalledTimes(1);
    });

    it('non-Error thrown includes fallback message', async () => {
      const deps = createDeps({
        requestToolPermission: vi.fn().mockRejectedValue('string error'),
      });
      const result = await handleToolPermissionWithService(deps, createParams());
      assertZodCompliantDeny(result);
      expect(result.message).toBe('Permission request cancelled');
    });
  });
});

describe('handleToolPermissionFallback', () => {
  function createDeps(overrides?: any) {
    return {
      permissions: {
        sessionApprovedPatterns: new Set<string>(),
        pendingToolPermissions: new Map(),
      },
      logSecurity: vi.fn(),
      logAgentMessage: vi.fn().mockResolvedValue(undefined),
      emit: vi.fn(),
      pollForPermissionResponse: vi.fn().mockResolvedValue(undefined),
      savePattern: vi.fn().mockResolvedValue(undefined),
      logError: vi.fn(),
      ...overrides,
    };
  }

  function createParams(overrides?: any) {
    return {
      toolName: 'Bash',
      input: { command: 'npm test' },
      options: { signal: new AbortController().signal },
      sessionId: 'test-session',
      workspacePath: '/test/workspace',
      ...overrides,
    };
  }

  describe('Zod schema compliance', () => {
    it('session-cached pattern allow includes updatedInput', async () => {
      const input = { command: 'npm test' };
      const deps = createDeps();
      deps.permissions.sessionApprovedPatterns.add(generateToolPattern('Bash', input));
      const result = await handleToolPermissionFallback(deps, createParams());
      assertZodCompliantAllow(result);
    });

    it('a PreToolUse hook ask prompts even when the pattern is approved this session (#1741)', async () => {
      const deps = createDeps();
      deps.permissions.sessionApprovedPatterns.add(generateToolPattern('Bash', { command: 'npm test' }));
      void handleToolPermissionFallback(deps, createParams({ options: { signal: new AbortController().signal, decisionReasonType: 'hook' } }));
      await vi.waitFor(() => expect(deps.permissions.pendingToolPermissions.size).toBe(1));
    });

    it('WebFetch wildcard allow includes updatedInput', async () => {
      const deps = createDeps();
      deps.permissions.sessionApprovedPatterns.add('WebFetch');
      const params = createParams({ toolName: 'WebFetch', input: { url: 'https://example.com' } });
      const result = await handleToolPermissionFallback(deps, params);
      assertZodCompliantAllow(result);
    });

    it('user allow response includes updatedInput', async () => {
      const deps = createDeps();
      const params = createParams();
      const resultPromise = handleToolPermissionFallback(deps, params);

      // Simulate user approving via the pending permission map
      await vi.waitFor(() => {
        expect(deps.permissions.pendingToolPermissions.size).toBe(1);
      });
      const [, pending] = [...deps.permissions.pendingToolPermissions.entries()][0];
      pending.resolve({ decision: 'allow', scope: 'once' });

      const result = await resultPromise;
      assertZodCompliantAllow(result);
    });

    it('carries the Bash description to the durable message', async () => {
      const deps = createDeps();
      const input = { command: 'mkdir -p out && cp -R dist out/', description: 'Copy build output into out/' };
      const resultPromise = handleToolPermissionFallback(deps, createParams({ input }));

      await vi.waitFor(() => {
        expect(deps.permissions.pendingToolPermissions.size).toBe(1);
      });
      expect(JSON.parse(deps.logAgentMessage.mock.calls[0][1]).input.description).toBe('Copy build output into out/');
      const [, pending] = [...deps.permissions.pendingToolPermissions.entries()][0];
      pending.resolve({ decision: 'deny', scope: 'once' });
      await resultPromise;
    });

    it('user deny response includes message', async () => {
      const deps = createDeps();
      const params = createParams();
      const resultPromise = handleToolPermissionFallback(deps, params);

      await vi.waitFor(() => {
        expect(deps.permissions.pendingToolPermissions.size).toBe(1);
      });
      const [, pending] = [...deps.permissions.pendingToolPermissions.entries()][0];
      pending.resolve({ decision: 'deny', scope: 'once' });

      const result = await resultPromise;
      assertZodCompliantDeny(result);
    });

    it('abort signal deny includes message', async () => {
      const controller = new AbortController();
      const deps = createDeps();
      const params = createParams({ options: { signal: controller.signal } });
      const resultPromise = handleToolPermissionFallback(deps, params);

      await vi.waitFor(() => {
        expect(deps.permissions.pendingToolPermissions.size).toBe(1);
      });
      controller.abort();

      const result = await resultPromise;
      assertZodCompliantDeny(result);
    });

    it('an abort persists an expired result for the prompt card (#1987)', async () => {
      const controller = new AbortController();
      const deps = createDeps();
      const resultPromise = handleToolPermissionFallback(deps, createParams({ options: { signal: controller.signal } }));
      await vi.waitFor(() => expect(deps.permissions.pendingToolPermissions.size).toBe(1));
      controller.abort();
      await resultPromise;
      const records = deps.logAgentMessage.mock.calls.map(([, content]: [string, string]) => JSON.parse(content));
      expect(records[1]).toMatchObject({ type: 'nimbalyst_tool_result', tool_use_id: records[0].id });
      expect(JSON.parse(records[1].result)).toMatchObject({ decision: 'deny', expired: true, reason: 'aborted' });
    });

    it('rejected promise deny includes message', async () => {
      const deps = createDeps();
      const params = createParams();
      const resultPromise = handleToolPermissionFallback(deps, params);

      await vi.waitFor(() => {
        expect(deps.permissions.pendingToolPermissions.size).toBe(1);
      });
      const [, pending] = [...deps.permissions.pendingToolPermissions.entries()][0];
      pending.reject(new Error('Session ended'));

      const result = await resultPromise;
      assertZodCompliantDeny(result);
      expect(result.message).toBe('Session ended');
    });
  });

  describe('pattern persistence', () => {
    it.each(['session', 'always', 'always-all'])('limits a stale %s response to one call when rule creation is suppressed', async (scope) => {
      const deps = createDeps();
      const hints = { defaultToNo: true, suppressAlwaysAllowRule: true };
      const promise = handleToolPermissionFallback(deps, createParams({ options: { signal: new AbortController().signal, ...hints } }));
      await vi.waitFor(() => expect(deps.permissions.pendingToolPermissions.size).toBe(1));
      const [, pending] = [...deps.permissions.pendingToolPermissions.entries()][0];
      pending.resolve({ decision: 'allow', scope });
      expect((await promise).behavior).toBe('allow');
      expect(deps.savePattern).not.toHaveBeenCalled();
      expect(deps.permissions.sessionApprovedPatterns.size).toBe(0);
      expect(pending.request).toMatchObject(hints);
      expect(JSON.parse(deps.logAgentMessage.mock.calls[0][1]).input).toMatchObject(hints);
      expect(deps.emit).toHaveBeenCalledWith('toolPermission:resolved', expect.objectContaining({ response: { decision: 'allow', scope: 'once' } }));
    });

    it('allow-always saves pattern to disk', async () => {
      const deps = createDeps();
      const params = createParams();
      const resultPromise = handleToolPermissionFallback(deps, params);

      await vi.waitFor(() => {
        expect(deps.permissions.pendingToolPermissions.size).toBe(1);
      });
      const [, pending] = [...deps.permissions.pendingToolPermissions.entries()][0];
      pending.resolve({ decision: 'allow', scope: 'always' });

      await resultPromise;
      expect(deps.savePattern).toHaveBeenCalled();
    });

    it('allow-session adds to session cache but not disk', async () => {
      const deps = createDeps();
      const params = createParams();
      const resultPromise = handleToolPermissionFallback(deps, params);

      await vi.waitFor(() => {
        expect(deps.permissions.pendingToolPermissions.size).toBe(1);
      });
      const [, pending] = [...deps.permissions.pendingToolPermissions.entries()][0];
      pending.resolve({ decision: 'allow', scope: 'session' });

      await resultPromise;
      expect(deps.permissions.sessionApprovedPatterns.size).toBe(1);
      expect(deps.savePattern).not.toHaveBeenCalled();
    });

    it('allow-once does not cache or save', async () => {
      const deps = createDeps();
      const params = createParams();
      const resultPromise = handleToolPermissionFallback(deps, params);

      await vi.waitFor(() => {
        expect(deps.permissions.pendingToolPermissions.size).toBe(1);
      });
      const [, pending] = [...deps.permissions.pendingToolPermissions.entries()][0];
      pending.resolve({ decision: 'allow', scope: 'once' });

      await resultPromise;
      expect(deps.permissions.sessionApprovedPatterns.size).toBe(0);
      expect(deps.savePattern).not.toHaveBeenCalled();
    });
  });
});
