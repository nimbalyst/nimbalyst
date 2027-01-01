import React from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { hiddenGutterItemsAtom, toggleGutterItemHiddenAtom } from '../../../../store/atoms/appSettings';
import { SettingsToggle } from '../../SettingsToggle';

/** Shows or hides an agent's usage in the navigation gutter. The gutter's own menu changes the same setting. */
export function UsageIndicatorToggle({ agentId, gutterItem, description, testId }: {
  agentId: 'claude-code' | 'openai-codex';
  gutterItem: 'claude-usage' | 'codex-usage';
  description: string;
  testId?: string;
}): React.ReactElement {
  const hidden = useAtomValue(hiddenGutterItemsAtom).includes(gutterItem);
  const setHidden = useSetAtom(toggleGutterItemHiddenAtom);
  return (
    <SettingsToggle
      variant="enable"
      settingId={`${agentId}.usage-indicator`}
      description={description}
      checked={!hidden}
      onChange={(checked) => setHidden({ id: gutterItem, hidden: !checked })}
      testId={testId}
    />
  );
}
