/**
 * Static singleton repository for TranscriptRuntime access.
 * Follows the same pattern as TranscriptEventRepository: the Electron main
 * process calls setService() at startup, and SessionManager accesses
 * the service via the static methods.
 */

import type { TranscriptRuntime } from '../../ai/server/transcript/TranscriptRuntime';

let serviceInstance: TranscriptRuntime | null = null;

export const TranscriptMigrationRepository = {
  setService(service: TranscriptRuntime): void {
    serviceInstance = service;
  },

  clearService(): void {
    serviceInstance = null;
  },

  getService(): TranscriptRuntime {
    if (!serviceInstance) {
      throw new Error('Transcript migration service has not been provided to the runtime');
    }
    return serviceInstance;
  },

  hasService(): boolean {
    return serviceInstance != null;
  },
};
