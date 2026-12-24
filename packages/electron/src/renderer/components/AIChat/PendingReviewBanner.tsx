import React, { useState, useCallback } from 'react';
import { useAtomValue } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { sessionPendingReviewFilesAtom } from '../../store/atoms/sessionFiles';
import { keepSessionReviews } from '../../services/bulkReview';

interface PendingReviewBannerProps {
  workspacePath?: string;
  sessionId?: string | null;
}

export function PendingReviewBanner({ workspacePath, sessionId }: PendingReviewBannerProps) {
  const effectiveSessionId = sessionId || '__no_session__';
  const pendingReviewFiles = useAtomValue(sessionPendingReviewFilesAtom(effectiveSessionId));
  const pendingCount = sessionId ? pendingReviewFiles.size : 0;
  const [isClearing, setIsClearing] = useState(false);

  const handleClearAll = useCallback(async () => {
    if (!workspacePath || !sessionId || isClearing) return;

    setIsClearing(true);
    try {
      await keepSessionReviews(workspacePath, [sessionId]);
    } finally {
      setIsClearing(false);
    }
  }, [workspacePath, sessionId, isClearing]);

  // Don't render if no pending files
  if (pendingCount === 0) {
    return null;
  }

  return (
    <div className="pending-review-banner flex items-center justify-between px-3 py-2 bg-amber-400/10 border-b border-amber-400/30">
      <div className="pending-review-banner__info flex items-center gap-2">
        <MaterialSymbol icon="rate_review" size={16} className="pending-review-banner__icon text-nim-warning" />
        <span className="pending-review-banner__text text-xs text-nim-warning font-medium">
          <span className="pending-review-banner__count font-semibold">{pendingCount}</span>
          {' '}file{pendingCount !== 1 ? 's' : ''} pending review
        </span>
      </div>
      <button
        className="pending-review-banner__clear-btn flex items-center gap-1 px-2.5 py-1 bg-transparent border border-nim-warning rounded text-nim-warning text-[11px] font-medium cursor-pointer transition-all duration-200 font-inherit hover:enabled:bg-amber-400/15 disabled:opacity-50 disabled:cursor-not-allowed"
        onClick={handleClearAll}
        disabled={isClearing}
        title="Accept all pending AI changes"
      >
        <MaterialSymbol icon="check_circle" size={14} />
        {isClearing ? 'Keeping...' : 'Keep All'}
      </button>
    </div>
  );
}
