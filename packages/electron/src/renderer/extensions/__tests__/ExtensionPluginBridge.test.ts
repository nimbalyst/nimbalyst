// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { getExtensionLexicalExtensions } from '@nimbalyst/runtime/editor/extensions/extensionLexicalExtensionsStore';

const loader = vi.hoisted(() => ({
  commands: [] as unknown[],
  notify: () => {},
}));

vi.mock('@nimbalyst/runtime/extensions/ExtensionLoader', () => ({
  getExtensionLoader: () => ({
    getSlashCommands: () => loader.commands,
    getNodes: () => [],
    getTransformers: () => [],
    getLexicalExtensions: () => [],
    subscribe: (listener: () => void) => { loader.notify = listener; },
  }),
}));

import { initializeExtensionPluginBridge } from '../ExtensionPluginBridge';

const command = (id: string) => ({ extensionId: 'x', contribution: { id, title: id }, handler: () => {} });

// A new snapshot rebuilds every open markdown editor.
it('keeps the published extensions until the slash commands change', () => {
  loader.commands = [command('math.inline')];
  initializeExtensionPluginBridge();
  const first = getExtensionLexicalExtensions();
  expect(first).toHaveLength(1);

  loader.notify(); // an unrelated extension loaded
  expect(getExtensionLexicalExtensions()).toBe(first);

  loader.commands = [command('math.inline'), command('math.block')];
  loader.notify();
  expect(getExtensionLexicalExtensions()).not.toBe(first);
});
