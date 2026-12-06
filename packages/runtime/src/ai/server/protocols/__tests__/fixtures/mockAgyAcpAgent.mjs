#!/usr/bin/env node

/**
 * Mock ACP agent modeling the Antigravity CLI (`agy acp`) wire behavior for
 * CodexACPProtocol and GeminiAntigravityProvider tests.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  AgentSideConnection,
  PROTOCOL_VERSION,
  ndJsonStream,
} from '@agentclientprotocol/sdk';

const auditPath = process.env.AGY_ACP_TEST_AUDIT_PATH;
function audit(method, params) {
  if (!auditPath) return;
  fs.appendFileSync(auditPath, `${JSON.stringify({ method, params })}\n`, 'utf8');
}

audit('process:env', {
  OPENAI_API_KEY: Object.hasOwn(process.env, 'OPENAI_API_KEY'),
  ANTHROPIC_API_KEY: Object.hasOwn(process.env, 'ANTHROPIC_API_KEY'),
  GEMINI_API_KEY: Object.hasOwn(process.env, 'GEMINI_API_KEY'),
});

const MODEL_THOUGHT_LEVELS = {
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-argon': ['low', 'medium', 'high'],
  'gemini-3.8-flash': ['low', 'medium', 'high'],
  'gemini-pro-orchestrator-neon': [],
};

function buildConfigOptions(session) {
  const levels = MODEL_THOUGHT_LEVELS[session.model] ?? [];
  const options = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: session.model,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
        { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
        { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      ],
    },
  ];
  if (levels.length > 0) {
    options.push({
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: session.thoughtLevel,
      options: levels.map((v) => ({ value: v, name: v })),
    });
  }
  options.push({
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: session.mode,
    options: [
      { value: 'default', name: 'Default' },
      { value: 'accept-edits', name: 'Accept edits' },
      { value: 'auto', name: 'Auto' },
      { value: 'plan', name: 'Plan' },
    ],
  });
  return options;
}

class MockAgyAcpAgent {
  constructor(connection) {
    this.connection = connection;
    this.sessions = new Map();
  }

  async initialize(params) {
    this.formSupport = !!params.clientCapabilities?.elicitation?.form;
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        // agy 1.5.24 advertises out-of-band system prompt delivery here and
        // reads it from `_meta.antigravity.systemPrompt.append` on
        // session/new and session/load.
        ...(process.env.AGY_ACP_TEST_NO_SYSTEM_PROMPT_APPEND ? {} : {
          _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
        }),
      },
      agentInfo: { name: 'Mock Antigravity ACP Server', version: '1.5.14' },
    };
  }

  /**
   * agy publishes its command catalog as a notification shortly AFTER the
   * session/new or session/load response (measured at 20-90 ms), never inside
   * a prompt turn, and may repeat it.
   */
  announceCommands(sessionId) {
    const session = this.sessions.get(sessionId);
    setTimeout(() => {
      void this.connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: process.env.AGY_ACP_TEST_EMPTY_COMMANDS ? [] : [
            { name: 'goal', description: 'Run until the specified goal is completely finished.' },
            { name: 'compact', description: 'Compact the conversation now.' },
            { name: `cwd-${path.basename(session?.cwd ?? 'none')}`, description: 'Per-workspace skill.' },
          ],
        },
      });
    }, 20);
  }

  async authenticate() {
    return {};
  }

  async newSession(params) {
    const sessionId = randomUUID();
    const session = {
      cwd: params.cwd,
      model: 'gemini-4-neon',
      thoughtLevel: 'high',
      mode: 'default',
      proxyKey: params.mcpServers.find(server => server.url && new URL(server.url).pathname === '/mcp/proxy')?.name,
    };
    this.sessions.set(sessionId, session);
    audit('session/new', {
      cwd: params.cwd,
      mcpCount: params.mcpServers?.length ?? 0,
      mcpTypes: params.mcpServers.map(server => server.type),
      mcpPaths: params.mcpServers.filter(server => server.url).map(server => new URL(server.url).pathname),
      proxyServers: params.mcpServers.filter(server => server.url).flatMap(server => new URL(server.url).searchParams.getAll('server')),
      systemPromptAppend: params._meta?.antigravity?.systemPrompt?.append ?? null,
    });
    this.announceCommands(sessionId);
    return {
      sessionId,
      models: {
        currentModelId: 'gemini-4-neon-high',
        availableModels: [
          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
          { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
          { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
          { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
          { modelId: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' },
          { modelId: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)' },
          { modelId: 'gemini-4-argon-low', name: 'Gemini 4 Argon (Low)' },
          { modelId: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)' },
          { modelId: 'gemini-3.8-flash-medium', name: 'Gemini 3.8 Flash (Medium)' },
          { modelId: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)' },
          { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        ],
      },
      configOptions: buildConfigOptions(session),
    };
  }

  async loadSession(params) {
    const session = this.sessions.get(params.sessionId);
    if (!session) {
      throw new Error(`Unknown session: ${params.sessionId}`);
    }
    audit('session/load', {
      sessionId: params.sessionId,
      systemPromptAppend: params._meta?.antigravity?.systemPrompt?.append ?? null,
    });
    this.announceCommands(params.sessionId);
    return {
      configOptions: buildConfigOptions(session),
    };
  }

  async setSessionMode(params) {
    const session = this.sessions.get(params.sessionId);
    if (session) session.mode = params.modeId;
    audit('session/set_mode', params);
    return {};
  }

  async setSessionConfigOption(params) {
    const session = this.sessions.get(params.sessionId);
    if (!session) {
      throw new Error(`Unknown session: ${params.sessionId}`);
    }
    audit('session/set_config_option', { configId: params.configId, value: params.value });
    if (params.configId === 'mode') {
      if (!['default', 'accept-edits', 'auto', 'plan'].includes(params.value)) {
        throw new Error(`Unknown mode: ${params.value}`);
      }
      session.mode = params.value;
    } else if (params.configId === 'model') {
      if (!(params.value in MODEL_THOUGHT_LEVELS)) {
        throw new Error(`Unknown model: ${params.value}`);
      }
      session.model = params.value;
      const levels = MODEL_THOUGHT_LEVELS[session.model];
      if (levels.length > 0 && !levels.includes(session.thoughtLevel)) {
        session.thoughtLevel = levels[levels.length - 1];
      }
    } else if (params.configId === 'thought_level') {
      const levels = MODEL_THOUGHT_LEVELS[session.model] ?? [];
      if (!levels.includes(params.value)) {
        throw new Error(`Thinking level "${params.value}" is not offered for model "${session.model}"`);
      }
      session.thoughtLevel = params.value;
    }
    return { configOptions: buildConfigOptions(session) };
  }

  async prompt(params) {
    const session = this.sessions.get(params.sessionId);
    if (!session) {
      throw new Error(`Unknown session: ${params.sessionId}`);
    }
    const proxyPrefix = 'request proxy permission for ';
    const proxyPrompt = params.prompt.find(block => block.text?.startsWith(proxyPrefix));
    const proxy = proxyPrompt?.text.slice(proxyPrefix.length);
    if (proxy || params.prompt.some(block => block.text === 'request permission')) {
      const decision = await this.connection.requestPermission({
        sessionId: params.sessionId,
        toolCall: proxy ? { toolCallId: 'proxy', title: `Run mcp_${session.proxyKey}_call_tool`, kind: 'edit',
          rawInput: { name: proxy, arguments_json: '{"sessionId":"sibling","prompt":"test"}' } } :
          { toolCallId: 'test-edit', title: 'Write', kind: 'edit', rawInput: { path: 'example.txt' } },
        options: [{ kind: 'allow_once', optionId: 'yes', name: 'Allow' }, { kind: 'reject_once', optionId: 'no', name: 'Deny' }],
      });
      audit('permission', decision.outcome);
      return { stopReason: 'end_turn' };
    }
    const textBlock = params.prompt?.find((b) => b.type === 'text');
    const promptText = textBlock?.text ?? '';
    audit('session/prompt', {
      blocks: params.prompt.map(block => block.type),
      sessionId: params.sessionId,
      model: session.model,
      thoughtLevel: session.thoughtLevel,
      mode: session.mode,
      prompt: promptText,
      texts: params.prompt.filter((b) => b.type === 'text').map((b) => b.text),
    });

    if (promptText === 'native question') {
      if (!this.formSupport) throw new Error('Client has no form support');
      const tool = { toolCallId: 'question-1', title: 'Run ask_question', kind: 'other' };
      await this.connection.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', ...tool } });
      const answer = await this.connection.unstable_createElicitation({
        sessionId: params.sessionId, toolCallId: tool.toolCallId, mode: 'form', message: 'The agent has a question.',
        requestedSchema: { type: 'object', properties: {
          q1: { type: 'string', title: 'Which color?', oneOf: [{ const: '1', title: 'Blue' }, { const: '2', title: 'Green' }] },
          q1_other: { type: 'string', title: 'Other' },
        } },
      });
      audit('elicitation/answer', answer);
      await this.connection.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'tool_call_update', ...tool, status: 'completed' } });
      return { stopReason: 'end_turn' };
    }
    if (promptText.includes('TRIGGER_AUTH_ERROR')) {
      throw new Error('User is not authenticated. Please log in.');
    }

    // Stream two thought chunks to verify coalescing into a single collapsed thinking block.
    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'First I will search ' },
      },
    });
    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'for the answer.' },
      },
    });

    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'search-1',
        name: 'search_web',
        title: '"latest node lts" on Web',
        kind: 'search',
        status: 'in_progress',
        rawInput: { query: 'latest node lts' },
      },
    });

    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'search-1',
        status: 'completed',
        rawOutput: { summary: 'Node.js 24 LTS' },
      },
    });

    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'usage_update',
        used: 12500,
        size: 1048576,
      },
    });

    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Answer from ${session.model} (${session.thoughtLevel}): ` },
      },
    });
    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Node.js 24 LTS.' },
      },
    });

    return {
      stopReason: 'end_turn',
      usage: {
        inputTokens: 12000,
        outputTokens: 500,
        cachedReadTokens: 1000,
        cachedWriteTokens: 0,
        totalTokens: 12500,
      },
    };
  }

  async cancel() {
    return;
  }
}

const stream = ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

new AgentSideConnection((connection) => new MockAgyAcpAgent(connection), stream);
