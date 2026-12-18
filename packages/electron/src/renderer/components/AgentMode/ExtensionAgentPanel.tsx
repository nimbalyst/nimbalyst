import React, { useInsertionEffect, useMemo } from 'react';
import type { AgentPanelProps } from '@nimbalyst/extension-sdk';
import type { LoadedAgentPanel } from '@nimbalyst/runtime/extensions/ExtensionLoader';
import { store } from '@nimbalyst/runtime/store';
import { extensionAgentPanelsAtom } from '../../store/atoms/extensionAgentPanels';

export function ExtensionAgentPanel({
  panel,
  sessionId,
  workspacePath,
}: Pick<AgentPanelProps, 'sessionId' | 'workspacePath'> & { panel: LoadedAgentPanel }) {
  const { id, extensionId, component: PanelComponent, contribution } = panel;
  const binding = useMemo(() => {
    const lifetime = { mounted: false };
    const host: AgentPanelProps['host'] = {
      async sendMessage(text) {
        if (!lifetime.mounted || !store.get(extensionAgentPanelsAtom).some(panel =>
          panel.id === id && panel.contribution === contribution && panel.component === PanelComponent
        )) {
          throw new Error('This extension panel is unavailable.');
        }
        return window.electronAPI.invoke('ai:queueExtensionPanelMessage', sessionId, {
          extensionId,
          panelId: contribution.id,
          workspacePath,
        }, text);
      },
    };
    return { host, lifetime };
  }, [id, extensionId, contribution, PanelComponent, sessionId, workspacePath]);
  // Activate during commit so the extension can use its host in its layout effects.
  useInsertionEffect(() => {
    binding.lifetime.mounted = true;
    return () => { binding.lifetime.mounted = false; };
  }, [binding]);
  return <PanelComponent sessionId={sessionId} workspacePath={workspacePath} host={binding.host} />;
}
