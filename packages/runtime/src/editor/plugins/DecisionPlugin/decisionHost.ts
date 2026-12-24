/**
 * Host hook for decision blocks. A host that owns the file a block sits in,
 * and cannot let the block write its own editor buffer, can take over
 * sealing: it writes the answer into its stored copy of the file itself. The
 * phone's answer-only view of a run sheet is the one such host
 * (`answerOnly.ts`).
 *
 * Only the solo path asks (no shared votes). One slot per process, set at
 * startup like `setCitationHost`. With nothing set, or when the host answers
 * `{ handled: false }`, the block seals its own node.
 */

import type { DecisionSealInput } from './decisionFence';

export type { DecisionSealInput } from './decisionFence';

export interface DecisionSealRequest {
  /** The page the block sits on, as the host's tabs name it; null when unknown. */
  filePath: string | null;
  /** The `id` written in the fence, or null when the fence has none. Never a minted id. */
  explicitId: string | null;
  /** `decisionQuestionFingerprint` of the block as rendered when the person clicked. */
  questionFingerprint: string;
  /** What `sealDecisionFence` takes, without `resolvedAt`; the host stamps the time when it writes. */
  seal: DecisionSealInput;
}

export type DecisionSealHostResult =
  | { handled: false }
  | { handled: true; ok: true }
  | { handled: true; ok: false; error: string };

export interface DecisionHost {
  sealBlock?: (request: DecisionSealRequest) => Promise<DecisionSealHostResult>;
}

let host: DecisionHost = {};

export function setDecisionHost(next: DecisionHost | undefined): void {
  host = next ?? {};
}

export function getDecisionHost(): DecisionHost {
  return host;
}
