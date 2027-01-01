import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { describe, it, expect, vi } from 'vitest';
import { CodexSDKProtocol } from '../CodexSDKProtocol';

function createAsyncEventStream(events: any[]): AsyncIterable<any> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        yield event;
      }
    },
  };
}

describe('CodexSDKProtocol', () => {
  it('emits a raw_event for every SDK event, including unknown shapes', async () => {
    const sdkEvents = [
      { type: 'unknown.output', payload: { id: 1 } },
      {
        type: 'item.completed',
        item: {
          type: 'agent_message',
          text: 'hello from codex',
        },
      },
    ];

    const runStreamed = vi.fn(async () => ({
      events: createAsyncEventStream(sdkEvents),
    }));

    const startThread = vi.fn(() => ({
      id: 'thread-raw-events',
      runStreamed,
    }));

    const protocol = new CodexSDKProtocol(
      'test-key',
      async () =>
        ({
          Codex: class {
            startThread = startThread;
            resumeThread = vi.fn();
          },
        }) as any
    );

    const session = await protocol.createSession({ workspacePath: process.cwd() });
    const emitted: any[] = [];

    for await (const event of protocol.sendMessage(session, { content: 'test' })) {
      emitted.push(event);
    }

    const rawEvents = emitted.filter((event) => event.type === 'raw_event');
    expect(rawEvents).toHaveLength(sdkEvents.length);
    expect(rawEvents[0].metadata?.rawEvent).toEqual(sdkEvents[0]);
    expect(rawEvents[1].metadata?.rawEvent).toEqual(sdkEvents[1]);
    expect(emitted.some((event) => event.type === 'text' && event.content === 'hello from codex')).toBe(true);
  });

  it('captures thread.started IDs without emitting empty text chunks', async () => {
    const runStreamed = vi.fn(async () => ({
      events: createAsyncEventStream([
        { type: 'thread.started', thread_id: 'thread-from-stream' },
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: 'resumed content',
          },
        },
      ]),
    }));

    const startThread = vi.fn(() => ({
      id: '',
      runStreamed,
    }));

    const protocol = new CodexSDKProtocol(
      'test-key',
      async () =>
        ({
          Codex: class {
            startThread = startThread;
            resumeThread = vi.fn();
          },
        }) as any
    );

    const session = await protocol.createSession({ workspacePath: process.cwd() });
    const emitted: any[] = [];

    for await (const event of protocol.sendMessage(session, { content: 'test' })) {
      emitted.push(event);
    }

    expect(session.id).toBe('thread-from-stream');
    expect(emitted.some((event) => event.type === 'text' && event.content === '')).toBe(false);
  });

  it('forwards raw.additionalDirectories to startThread so the CLI gets --add-dir', async () => {
    const runStreamed = vi.fn(async () => ({
      events: createAsyncEventStream([
        {
          type: 'item.completed',
          item: { type: 'agent_message', text: 'ok' },
        },
      ]),
    }));

    const startThread = vi.fn((_options?: Record<string, unknown>) => ({
      id: 'thread-add-dir',
      runStreamed,
    }));

    const protocol = new CodexSDKProtocol(
      'test-key',
      async () =>
        ({
          Codex: class {
            startThread = startThread;
            resumeThread = vi.fn();
          },
        }) as any
    );

    await protocol.createSession({
      workspacePath: '/projects/main',
      raw: {
        additionalDirectories: [
          '/projects/main_worktrees/proud-gorge',
          '/projects/main_worktrees/swift-falcon',
          // Filtered: empty / non-string entries should not reach the SDK.
          '',
          undefined as unknown as string,
        ],
      },
    } as any);

    expect(startThread).toHaveBeenCalledTimes(1);
    const passedOptions = startThread.mock.calls[0]![0] as Record<string, unknown>;
    expect(passedOptions.workingDirectory).toBe('/projects/main');
    expect(passedOptions.additionalDirectories).toEqual([
      '/projects/main_worktrees/proud-gorge',
      '/projects/main_worktrees/swift-falcon',
    ]);
  });

  it('omits additionalDirectories when none are supplied', async () => {
    const startThread = vi.fn((_options?: Record<string, unknown>) => ({
      id: 't',
      runStreamed: vi.fn(),
    }));
    const protocol = new CodexSDKProtocol(
      'test-key',
      async () =>
        ({
          Codex: class {
            startThread = startThread;
            resumeThread = vi.fn();
          },
        }) as any
    );

    await protocol.createSession({ workspacePath: '/projects/main' });

    const passedOptions = startThread.mock.calls[0]![0] as Record<string, unknown>;
    expect('additionalDirectories' in passedOptions).toBe(false);
  });

  it('uses automatic review config for Agent-verified workspaces', async () => {
    const codexOptions: Record<string, unknown>[] = [];
    const startThread = vi.fn((_options?: Record<string, unknown>) => ({
      id: 'thread-agent-verified',
      runStreamed: vi.fn(),
    }));
    const protocol = new CodexSDKProtocol(
      'test-key',
      async () =>
        ({
          Codex: class {
            constructor(options: Record<string, unknown>) {
              codexOptions.push(options);
            }
            startThread = startThread;
            resumeThread = vi.fn();
          },
        }) as any
    );

    await protocol.createSession({
      workspacePath: '/projects/main',
      permissionMode: 'bypass-all',
      raw: {
        agentVerified: true,
        codexConfigOverrides: { show_raw_agent_reasoning: true },
      },
    });

    expect(codexOptions).toEqual([
      expect.objectContaining({
        config: {
          show_raw_agent_reasoning: true,
          approvals_reviewer: 'auto_review',
        },
      }),
    ]);
    expect(startThread).toHaveBeenCalledWith(expect.objectContaining({
      sandboxMode: 'workspace-write',
      approvalPolicy: 'on-request',
    }));
    expect(startThread.mock.calls[0]![0]).not.toHaveProperty('agentVerified');
  });

  it('passes image attachments as structured local_image inputs', async () => {
    const runStreamed = vi.fn(async () => ({
      events: createAsyncEventStream([
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: 'described image',
          },
        },
      ]),
    }));

    const startThread = vi.fn(() => ({
      id: 'thread-image-input',
      runStreamed,
    }));

    const protocol = new CodexSDKProtocol(
      'test-key',
      async () =>
        ({
          Codex: class {
            startThread = startThread;
            resumeThread = vi.fn();
          },
        }) as any
    );

    const session = await protocol.createSession({ workspacePath: process.cwd() });

    for await (const _event of protocol.sendMessage(session, {
      content: 'Describe this image',
      attachments: [
        {
          id: 'img-1',
          filename: 'ui.png',
          filepath: '/tmp/ui.png',
          mimeType: 'image/png',
          size: 1234,
          type: 'image',
          addedAt: Date.now(),
        },
      ],
    })) {
      // drain
    }

    expect(runStreamed).toHaveBeenCalledWith([
      { type: 'text', text: 'Describe this image' },
      { type: 'local_image', path: '/tmp/ui.png' },
    ], expect.any(Object));
  });

  it('inlines document attachments as additional text inputs', async () => {
    const tmpFile = path.join(os.tmpdir(), `nimbalyst-codex-sdk-doc-${Date.now()}.txt`);
    await fs.writeFile(tmpFile, 'attached notes', 'utf-8');

    const runStreamed = vi.fn(async () => ({
      events: createAsyncEventStream([
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: 'processed document',
          },
        },
      ]),
    }));

    const startThread = vi.fn(() => ({
      id: 'thread-document-input',
      runStreamed,
    }));

    const protocol = new CodexSDKProtocol(
      'test-key',
      async () =>
        ({
          Codex: class {
            startThread = startThread;
            resumeThread = vi.fn();
          },
        }) as any
    );

    try {
      const session = await protocol.createSession({ workspacePath: process.cwd() });

      for await (const _event of protocol.sendMessage(session, {
        content: 'Review @notes.txt',
        attachments: [
          {
            id: 'doc-1',
            filename: 'notes.txt',
            filepath: tmpFile,
            mimeType: 'text/plain',
            size: 14,
            type: 'document',
            addedAt: Date.now(),
          },
        ],
      })) {
        // drain
      }

      expect(runStreamed).toHaveBeenCalledWith([
        { type: 'text', text: 'Review @notes.txt' },
        { type: 'text', text: '<file name="notes.txt">\nattached notes\n</file>' },
      ], expect.any(Object));
    } finally {
      await fs.unlink(tmpFile).catch(() => {});
    }
  });
});

describe('CodexSDKProtocol terminal errors', () => {
  function createProtocol(runStreamed: any) {
    const startThread = vi.fn(() => ({
      id: 'thread-terminal-errors',
      runStreamed,
    }));
    return new CodexSDKProtocol(
      'test-key',
      async () =>
        ({
          Codex: class {
            startThread = startThread;
            resumeThread = vi.fn();
          },
        }) as any
    );
  }

  async function collect(protocol: CodexSDKProtocol, session: any, content: string) {
    const emitted: any[] = [];
    for await (const event of protocol.sendMessage(session, { content })) {
      emitted.push(event);
    }
    return emitted;
  }

  it('emits a terminal task_complete error once when an error event already reported it', async () => {
    const runStreamed = vi.fn(async () => ({
      events: createAsyncEventStream([
        { type: 'error', message: 'Example provider failure' },
        { type: 'task_complete', last_agent_message: null, error: { message: 'Example provider failure' } },
      ]),
    }));
    const protocol = createProtocol(runStreamed);
    const session = await protocol.createSession({ workspacePath: process.cwd() });

    const emitted = await collect(protocol, session, 'test');

    const errors = emitted.filter((event) => event.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].error).toBe('Example provider failure');
  });

  it('reports a terminal error and does not carry it into the next turn', async () => {
    const runStreamed = vi.fn()
      .mockResolvedValueOnce({
        events: createAsyncEventStream([
          { type: 'task_complete', last_agent_message: null, error: { message: 'Example provider failure' } },
        ]),
      })
      .mockResolvedValueOnce({
        events: createAsyncEventStream([
          { type: 'task_complete', last_agent_message: { text: 'recovered reply' } },
        ]),
      })
      .mockResolvedValueOnce({
        events: createAsyncEventStream([
          { type: 'turn.failed', error: { message: 'Example provider failure' } },
        ]),
      });
    const protocol = createProtocol(runStreamed);
    const session = await protocol.createSession({ workspacePath: process.cwd() });

    const first = await collect(protocol, session, 'one');
    expect(first.filter((event) => event.type === 'error').map((event) => event.error)).toEqual([
      'Example provider failure',
    ]);

    const second = await collect(protocol, session, 'two');
    expect(second.filter((event) => event.type === 'error')).toHaveLength(0);
    expect(second.some((event) => event.type === 'text' && event.content === 'recovered reply')).toBe(true);

    const third = await collect(protocol, session, 'three');
    expect(third.filter((event) => event.type === 'error').map((event) => event.error)).toEqual([
      'Example provider failure',
    ]);
  });
});
