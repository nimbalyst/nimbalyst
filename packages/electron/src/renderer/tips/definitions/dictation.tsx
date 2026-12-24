/**
 * Tip: Dictation
 *
 * macOS only: that is where the default engine is system dictation, which
 * needs no API key. Elsewhere the default needs setup the tip does not cover.
 * System dictation is started by the shortcut and runs on its own; it is not
 * hold-to-talk, so the copy does not say "hold".
 */
import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import { KeyboardShortcuts, getShortcutDisplay } from '../../../shared/KeyboardShortcuts';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const MicIcon = <MaterialSymbol icon="keyboard_voice" size={16} />;
const shortcut = getShortcutDisplay(KeyboardShortcuts.dictation.holdToTalk);

const isMac = (): boolean =>
  typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac');

export const dictationTip: TipDefinition = {
  id: 'tip-dictation',
  name: 'Dictation',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) =>
      isMac() && context.hasReachedCount(FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED, 15),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: MicIcon,
    title: 'Talk instead of typing',
    body: `Press **${shortcut}** in the composer to start dictating, or use the microphone button. Your words land in the composer for you to edit before sending.`,
  },
};
