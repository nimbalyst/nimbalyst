import { classifyFailure, type FailureCause } from './failureCause';

export interface ExtensionFailureInput {
  extensionId: string;
  /** `backend`: a backend module. `renderer`: the extension's own bundle. */
  runtime: 'backend' | 'renderer';
  /** `start` never came up; `running` died after it had. */
  phase: 'start' | 'running';
  error?: unknown;
  exitCode?: number | null;
}

/** Our own extension ids are public. Anyone else's can name a private project. */
function analyticsExtensionId(extensionId: string): string {
  return /^com\.nimbalyst\.[a-z0-9-]{1,40}$/.test(extensionId) ? extensionId : 'third_party';
}

/** `extension_start_failed` properties; shared because both processes send it. */
export function extensionFailureProperties(input: ExtensionFailureInput): {
  extensionId: string;
  runtime: string;
  phase: string;
  errorCategory: FailureCause;
  exitCode?: number;
} {
  return {
    extensionId: analyticsExtensionId(input.extensionId),
    runtime: input.runtime,
    phase: input.phase,
    errorCategory: input.error === undefined ? 'process_exit' : classifyFailure(input.error).cause,
    ...(typeof input.exitCode === 'number' && { exitCode: input.exitCode }),
  };
}
