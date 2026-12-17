export interface IncrementalApproval {
  expectedTagId: string;
  operationId: string;
  acceptedGroups?: string[];
  rejectedGroups?: string[];
  remainingGroups?: string[];
}

export interface ReviewTarget {
  filePath: string;
  tagId: string;
  sessionId: string;
}

export interface ReviewAttachment {
  id: string;
  revision: number;
  dirty: boolean;
  busy: boolean;
  tagId: string | null;
}

export type ReviewRequest = { requestId: string; expiresAt: number } & (
  | { kind: 'inspect'; files: string[] }
  | { kind: 'keep'; target: ReviewTarget; owner: ReviewAttachment }
);

// One entry per requested path, in order. null means we could not establish
// ownership, whereas an empty array confirms no editors are attached.
export type ReviewResponse = (ReviewAttachment[] | null)[] | boolean;

export interface PendingCleared {
  workspacePath: string;
  sessionId?: string;
  clearedFiles: string[];
  completed: (ReviewTarget & { recipients: Pick<ReviewAttachment, 'id' | 'revision'>[] })[];
}

export interface BulkReviewResult {
  count: number;
  clearedFiles: string[];
  skippedFiles: string[];
}
