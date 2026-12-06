import type { FullConfig } from '@playwright/test';

export default function requireSingleWorker(config: FullConfig): void {
  if (config.workers !== 1) {
    throw new Error('Electron E2E tests share a database. Run Playwright with --workers=1.');
  }
}
