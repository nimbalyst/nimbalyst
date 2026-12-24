import { afterEach, describe, expect, it } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import { getRunSheetHost } from '@nimbalyst/runtime/editor/plugins/RunSheetPlugin/runSheetHost';
import { overviewPanelAvailableAtom } from '../../store/atoms/workstreamState';
import { applyRunSheetFeature } from '../registerRunSheetHost';

describe('Planning feature switch', () => {
  afterEach(() => applyRunSheetFeature(false));

  it('enables session links and Progress together and clears them on disable', () => {
    applyRunSheetFeature(true);
    expect(store.get(overviewPanelAvailableAtom)).toBe(true);
    expect(getRunSheetHost()?.getSession('this', '/ws/nimbalyst-local/orchestration/c.md').sessionId).toBe('c');
    applyRunSheetFeature(false);
    expect(store.get(overviewPanelAvailableAtom)).toBe(false);
    expect(getRunSheetHost()).toBeNull();
  });
});
