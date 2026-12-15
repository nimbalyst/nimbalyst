export interface MainBundleGraphCategory {
  name: string;
  test: (moduleId: string) => boolean;
}

export interface MainBundleGraphViolation {
  name: string;
  hits: string[];
}

export const MAIN_BUNDLE_GRAPH_CATEGORIES: MainBundleGraphCategory[];
export function normalizeMainBundleModuleId(moduleId: string): string;
export function findMainBundleGraphViolations(moduleIds: string[]): MainBundleGraphViolation[];
