import { createElement, useState } from 'react';

function InspectorPanel({ sessionId, workspacePath, host }) {
  const [error, setError] = useState('');
  return createElement('div', { 'data-session-id': sessionId, 'data-workspace-path': workspacePath },
    createElement('button', {
      type: 'button',
      onClick: () => { void host.sendMessage('The inspector sent this message.').catch(error => setError(error.message)); },
    }, 'Send from inspector'),
    error && createElement('span', { role: 'alert' }, error),
  );
}

export const agentPanels = { InspectorPanel };

function InspectWidget({ toolCall, host, isLive }) {
  const { label, action } = toolCall.arguments;
  const [error, setError] = useState('');
  return createElement('div', null,
    createElement('span', { 'data-testid': 'fixture-inspect-widget' }, `Inspected ${label}`),
    action?.type === 'button' && createElement('button', {
      type: 'button',
      'data-live': String(isLive),
      onClick: () => { void host.sendMessage(action.message).catch(error => setError(error.message)); },
    }, action.label),
    error && createElement('span', { role: 'alert' }, error),
  );
}

function ChooseWidget({ toolCall, host }) {
  const { label } = toolCall.presented?.data ?? {};
  return createElement(
    'button',
    {
      type: 'button',
      disabled: !host.submit,
      onClick: () => { void host.submit?.({ choice: 'approved' }); },
    },
    `Approve ${label}`,
  );
}

const inputSchema = {
  type: 'object',
  properties: { label: { type: 'string' } },
  required: ['label'],
};

export const aiTools = [
  {
    name: 'inspect',
    description: 'Inspect a label and show its transcript widget',
    scope: 'global',
    access: { kind: 'filesystem' },
    inputSchema: {
      ...inputSchema,
      properties: {
        ...inputSchema.properties,
        action: {
          type: 'object',
          properties: { type: { const: 'button' }, label: { type: 'string' }, message: { type: 'string' } },
          required: ['type', 'label', 'message'],
        },
      },
    },
    transcriptWidget: InspectWidget,
    async handler({ label }) { return { success: true, message: `Inspected ${label}` }; },
  },
  {
    name: 'choose',
    description: 'Ask for approval through a transcript widget',
    scope: 'global',
    access: { kind: 'filesystem' },
    inputSchema,
    interactive: true,
    transcriptWidget: ChooseWidget,
    async handler({ label }) { return { success: true, data: { label } }; },
  },
];
