import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import { dialogRef } from '../../contexts/DialogContext';
import { DIALOG_IDS } from '../../dialogs/registry';
import { KeyboardShortcuts, getShortcutDisplay } from '../../../shared/KeyboardShortcuts';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const KeyboardIcon = <MaterialSymbol icon="keyboard_command_key" size={16} />;
const shortcut = getShortcutDisplay(KeyboardShortcuts.help.keyboardShortcuts);

export const keyboardShortcutsTip: TipDefinition = {
  id: 'tip-keyboard-shortcuts',
  name: 'Keyboard Shortcuts Suggestion',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) =>
      context.hasReachedCount(FEATURE_USAGE_KEYS.APP_LAUNCH, 7),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: KeyboardIcon,
    title: 'Learn the shortcuts that matter',
    body: `**${shortcut}** opens the full list of shortcuts whenever you need one.`,
    action: {
      label: 'Open Shortcuts',
      onClick: () => {
        dialogRef.current?.open(DIALOG_IDS.KEYBOARD_SHORTCUTS, {});
      },
      variant: 'primary',
    },
  },
};
