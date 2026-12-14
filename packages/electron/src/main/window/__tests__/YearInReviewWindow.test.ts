// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { instances, recordUsage, FakeBrowserWindow } = vi.hoisted(() => {
  const instances: any[] = [];
  class FakeBrowserWindow {
    focus = vi.fn();
    loadURL = vi.fn();
    loadFile = vi.fn();
    on = vi.fn();
    isDestroyed = vi.fn(() => false);
    constructor() {
      instances.push(this);
    }
  }
  return { instances, recordUsage: vi.fn(), FakeBrowserWindow };
});

vi.mock('electron', () => ({
  default: {
    app: { getAppPath: () => '/app', isPackaged: false },
    BrowserWindow: FakeBrowserWindow,
  },
}));

vi.mock('../../utils/appPaths', () => ({ getPreloadPath: () => '/preload.js' }));

vi.mock('../../services/FeatureUsageService', () => ({
  FEATURES: { YEAR_IN_REVIEW_OPENED: 'year_in_review_opened' },
  FeatureUsageService: { getInstance: () => ({ recordUsage }) },
}));

import { createYearInReviewWindow } from '../YearInReviewWindow';

describe('createYearInReviewWindow', () => {
  beforeEach(() => {
    recordUsage.mockClear();
  });

  it('records a Year in Review open once per new window, not when refocusing it', () => {
    const first = createYearInReviewWindow();
    expect(recordUsage).toHaveBeenCalledTimes(1);
    expect(recordUsage).toHaveBeenCalledWith('year_in_review_opened');

    const second = createYearInReviewWindow();
    expect(second).toBe(first);
    expect(first.focus).toHaveBeenCalled();
    expect(recordUsage).toHaveBeenCalledTimes(1);
    expect(instances).toHaveLength(1);
  });
});
