import { createElement } from 'react';

function InspectWidget({ toolCall }) {
  return createElement('div', { 'data-testid': 'fixture-inspect-widget' }, `Inspected ${toolCall.arguments.label}`);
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
    inputSchema,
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
