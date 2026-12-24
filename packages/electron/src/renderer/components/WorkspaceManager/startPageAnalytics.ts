import { track } from '../../analytics/track';

/** How a project was opened from the start page (`project_open_started.method`). */
export type ProjectOpenMethod = 'open_folder' | 'new_project' | 'recent' | 'drag_drop' | 'tutorial';

export function bucketRecentCount(count: number): string {
  if (count <= 0) return '0';
  if (count <= 3) return '1-3';
  if (count <= 10) return '4-10';
  return '11+';
}

export function trackStartPageShown(setupPending: boolean, recentCount: number): void {
  track('start_page_shown', { setupPending, recentCountBucket: bucketRecentCount(recentCount) });
}

export function trackProjectOpenStarted(method: ProjectOpenMethod): void {
  track('project_open_started', { method });
}

export function trackProjectOpenCancelled(method: ProjectOpenMethod): void {
  track('project_open_cancelled', { method });
}
