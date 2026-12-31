/**
 * "Chat" mode of the tracker document view's right panel.
 *
 * This is the ordinary `ChatSidebar`, unmodified -- the same panel a
 * collaborative document gets. Opening it next to a tracker item does not
 * create a chat "about" the item; the item rides along as document context and
 * reaches the model when a command is sent. Session selection and creation stay
 * entirely with the standard sidebar.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { trackerItemByIdAtom } from '@nimbalyst/runtime/plugins/TrackerPlugin/trackerDataAtoms';
import { ChatSidebar } from '../ChatSidebar/ChatSidebar';
import { sessionRegistryAtom } from '../../store/atoms/sessions';
import {
  setTrackerDocumentChatSessionAtom,
  trackerModeLayoutAtom,
} from '../../store/atoms/trackers';
import { buildTrackerDocumentContext, resolveTrackerChatSessionId } from './trackerDocumentChat';

interface TrackerItemChatPanelProps {
  itemId: string;
  workspacePath: string;
  /** The panel is visible and the standard sidebar may initialize. */
  isActive: boolean;
  onFileOpen?: (filePath: string) => Promise<void> | void;
  onSwitchToAgentMode?: (sessionId?: string) => void;
}

export const TrackerItemChatPanel: React.FC<TrackerItemChatPanelProps> = ({
  itemId,
  workspacePath,
  isActive,
  onFileOpen,
  onSwitchToAgentMode,
}) => {
  const item = useAtomValue(trackerItemByIdAtom(itemId));
  const sessionRegistry = useAtomValue(sessionRegistryAtom);
  const modeLayout = useAtomValue(trackerModeLayoutAtom);
  const setChatSession = useSetAtom(setTrackerDocumentChatSessionAtom);

  const documentContext = useMemo(
    () => buildTrackerDocumentContext(itemId, item),
    [itemId, item],
  );

  const ownSessionId = useMemo(() => resolveTrackerChatSessionId({
    pairedSessionId: modeLayout.documentChatSessions[itemId],
    sessionRegistry,
  }), [itemId, modeLayout.documentChatSessions, sessionRegistry]);

  // The panel stays mounted while the user moves between items. An item with no
  // session of its own keeps the one already on screen, without being paired to
  // it: the sidebar picks a session only once, so null here would leave it on
  // its load error (#2346).
  const [lastSessionId, setLastSessionId] = useState<string | null>(null);
  useEffect(() => {
    if (ownSessionId) setLastSessionId(ownSessionId);
  }, [ownSessionId]);
  const sessionId = ownSessionId ?? resolveTrackerChatSessionId({
    pairedSessionId: lastSessionId,
    sessionRegistry,
  });

  const handleSessionIdChange = useCallback((nextSessionId: string | null) => {
    setChatSession({ itemId, sessionId: nextSessionId });
    // The sidebar's first pick can arrive after the user has moved to another item.
    setLastSessionId(nextSessionId);
  }, [itemId, setChatSession]);

  return (
    <div className="tracker-item-chat-panel flex h-full min-h-0 flex-col" data-testid="tracker-item-chat">
      <ChatSidebar
        workspacePath={workspacePath}
        isActive={isActive}
        sessionId={sessionId}
        onSessionIdChange={handleSessionIdChange}
        documentContext={documentContext}
        onFileOpen={onFileOpen}
        onSwitchToAgentMode={onSwitchToAgentMode}
      />
    </div>
  );
};
