/**
 * A larger view of a rendered Mermaid diagram (#1904, #1919). Shared by the
 * editor's Mermaid blocks and diagrams in the agent transcript. Built on the
 * transcript's FullscreenModal: Escape or a backdrop click closes it.
 */

import React from 'react';
import { FullscreenModal } from '../../../ui/AgentTranscript/components/FullscreenModal';

interface MermaidDiagramModalProps {
  svg: string | null;
  isOpen: boolean;
  onClose: () => void;
}

export const MermaidDiagramModal: React.FC<MermaidDiagramModalProps> = ({ svg, isOpen, onClose }) => (
  <FullscreenModal
    isOpen={isOpen && !!svg}
    onClose={onClose}
    ariaLabel="Diagram"
    contentClassName="mermaid-diagram-modal flex h-[92dvh] w-[96vw] max-w-[1600px] flex-col overflow-hidden rounded-lg border border-[var(--nim-border)] bg-[var(--nim-bg)] shadow-2xl"
  >
    <div className="mermaid-diagram-modal-header flex items-center justify-between border-b border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] px-3 py-2">
      <span className="text-sm font-medium text-[var(--nim-text)]">Mermaid Diagram</span>
      <button
        type="button"
        onClick={onClose}
        className="mermaid-diagram-modal-close rounded border border-[var(--nim-border)] bg-[var(--nim-bg)] px-2 py-1 text-xs text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)]"
      >
        Close
      </button>
    </div>
    <div
      data-testid="mermaid-diagram-modal-body"
      className="mermaid-diagram-modal-body flex-1 overflow-auto p-6 [&_svg]:!h-auto [&_svg]:!w-full [&_svg]:!max-w-full"
      dangerouslySetInnerHTML={{ __html: svg ?? '' }}
    />
  </FullscreenModal>
);
