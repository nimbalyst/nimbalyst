/**
 * Whether Retry does something for a route in this state. The one place
 * this is decided: `HostConnections.retry` acts only when it is true and is
 * a no-op otherwise, and the same answer is published as `HostView.retryActs`
 * for the page, which offers Retry exactly when it is true.
 *
 * - `stopped`: no client yet; Retry starts it.
 * - `storeUnavailable`: Retry opens the saved state again.
 * - `unreachable`: stopped or given up; Retry starts the attempts again.
 * - `connecting` while waiting out a delay: Retry attempts now. During an
 *   attempt there is nothing to start.
 * - `ready` with a folder not registered and no registration of it running:
 *   Retry registers every such folder.
 * - `ready` through sync while ssh waits for a person (a refused login): Retry
 *   tries ssh again.
 *
 * Pure, with no imports beyond types, so the page's tests use the same rule.
 */

export interface RetryFacts {
  status: { state: string; waiting?: unknown };
  folders: ReadonlyArray<{ projectId: string | null; registering: boolean }>;
  /** ssh failed for a reason a person has to mend, and is not tried again by itself. */
  sshWaits?: boolean;
}

export function retryActs(facts: RetryFacts): boolean {
  const { status } = facts;
  switch (status.state) {
    case 'stopped':
    case 'storeUnavailable':
    case 'unreachable':
      return true;
    case 'connecting':
      return status.waiting === true;
    case 'ready':
      return facts.sshWaits === true || facts.folders.some((folder) => !folder.projectId && !folder.registering);
    default:
      return false;
  }
}
