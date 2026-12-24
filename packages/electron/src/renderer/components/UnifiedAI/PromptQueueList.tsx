import React from 'react';
import { extensionPanelSenderLabel, extensionWidgetSenderLabel, mcpAppSenderLabel } from '@nimbalyst/runtime/ai/server/promptAttribution';

interface QueuedPromptAttachment {
  id: string;
  filename: string;
  type: 'image' | 'pdf' | 'document';
}

export interface QueuedPrompt {
  id: string;
  prompt: string;
  timestamp: number;
  attachments?: QueuedPromptAttachment[];
  widgetSender?: { extensionId: string };
  panelSender?: { extensionId: string };
  mcpAppSender?: { serverName: string };
}

interface PromptQueueListProps {
  queue: QueuedPrompt[];
  onCancel: (id: string) => void;
  onEdit?: (id: string, prompt: string) => void;
  onSendNow?: (id: string, prompt: string) => void;
  /** Prompts a Stop took out of the queue (#1744). They will not run. */
  stopped?: QueuedPrompt[];
  onDismissStopped?: (id: string) => void;
  onEditStopped?: (id: string, prompt: string) => void;
}

function PromptSender({ prompt }: { prompt: QueuedPrompt }) {
  const sender = prompt.mcpAppSender ? mcpAppSenderLabel(prompt.mcpAppSender.serverName)
    : prompt.panelSender ? extensionPanelSenderLabel(prompt.panelSender.extensionId)
    : prompt.widgetSender ? extensionWidgetSenderLabel(prompt.widgetSender.extensionId) : undefined;
  return sender
    ? <span className="prompt-queue-sender shrink-0 text-[11px] text-nim-muted">{sender}</span>
    : null;
}

function AttachmentIndicator({ attachments }: { attachments: QueuedPromptAttachment[] }) {
  const imageCount = attachments.filter(a => a.type === 'image').length;
  const fileCount = attachments.length - imageCount;

  const label = attachments.map(a => a.filename).join(', ');

  return (
    <span className="prompt-queue-attachments shrink-0 flex items-center gap-1 text-[11px] text-nim-muted" title={label}>
      {imageCount > 0 && (
        <span className="flex items-center gap-0.5">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
            <rect x="2" y="3" width="12" height="10" rx="1.5" stroke="currentColor" strokeWidth="1.5"/>
            <circle cx="5.5" cy="6.5" r="1" stroke="currentColor" strokeWidth="1"/>
            <path d="M2 11l3-3 2 2 3-3 4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>
          {imageCount > 1 && <span>{imageCount}</span>}
        </span>
      )}
      {fileCount > 0 && (
        <span className="flex items-center gap-0.5">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M9 2H4.5A1.5 1.5 0 003 3.5v9A1.5 1.5 0 004.5 14h7a1.5 1.5 0 001.5-1.5V6L9 2z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
            <path d="M9 2v4h4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>
          {fileCount > 1 && <span>{fileCount}</span>}
        </span>
      )}
    </span>
  );
}

/**
- PromptQueueList - Displays queued prompts waiting to be processed
 */
export function PromptQueueList({ queue, onCancel, onEdit, onSendNow, stopped = [], onDismissStopped, onEditStopped }: PromptQueueListProps) {
  if (queue.length === 0 && stopped.length === 0) {
    return null;
  }

  return (
    <div className="prompt-queue-list px-3 py-2 border-b border-nim bg-nim-secondary">
      {queue.length > 0 && (
      <div className="prompt-queue-header flex items-center mb-1.5">
        <span className="prompt-queue-count text-[11px] font-medium text-nim-muted uppercase tracking-wide">{queue.length} queued</span>
      </div>
      )}
      <div className="prompt-queue-items flex flex-col gap-1 max-h-[30vh] overflow-y-auto">
        {queue.map((item, index) => (
          <div key={item.id} className="prompt-queue-item flex items-center gap-2 px-2 py-1.5 bg-nim-tertiary border border-nim rounded text-[13px]">
            <span className="prompt-queue-number shrink-0 w-[18px] h-[18px] flex items-center justify-center bg-nim-tertiary rounded-full text-[11px] font-medium text-nim-muted">{index + 1}</span>
            <PromptSender prompt={item} />
            <span className="prompt-queue-text flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-nim-primary" title={item.prompt}>{item.prompt}</span>
            {item.attachments && item.attachments.length > 0 && (
              <AttachmentIndicator attachments={item.attachments} />
            )}
            {onSendNow && (
              <button
                className="prompt-queue-send-now shrink-0 w-5 h-5 flex items-center justify-center bg-transparent border-none rounded text-nim-muted cursor-pointer text-sm leading-none p-0 transition-all duration-150 hover:bg-nim-hover hover:text-nim-accent"
                onClick={() => onSendNow(item.id, item.prompt)}
                title="Interrupt and send now"
                type="button"
              >
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <path d="M9 1L3 9h4.5l-1 6L13 7H8.5L9 1z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              </button>
            )}
            {onEdit && (
              <button
                className="prompt-queue-edit shrink-0 w-5 h-5 flex items-center justify-center bg-transparent border-none rounded text-nim-muted cursor-pointer text-sm leading-none p-0 transition-all duration-150 hover:bg-nim-hover hover:text-nim-primary"
                onClick={() => onEdit(item.id, item.prompt)}
                title="Edit this prompt"
                type="button"
              >
                &#x270E;
              </button>
            )}
            <button
              className="prompt-queue-cancel shrink-0 w-5 h-5 flex items-center justify-center bg-transparent border-none rounded text-nim-muted cursor-pointer text-lg leading-none p-0 transition-all duration-150 hover:bg-nim-hover hover:text-nim-primary"
              onClick={() => onCancel(item.id)}
              title="Cancel this prompt"
              type="button"
            >
              ×
            </button>
          </div>
        ))}
      </div>
      {stopped.length > 0 && (
        <div className="prompt-queue-stopped">
          <div className={`prompt-queue-header flex items-center mb-1.5 ${queue.length > 0 ? 'mt-2' : ''}`}>
            <span className="prompt-queue-stopped-count text-[11px] font-medium text-nim-muted uppercase tracking-wide">
              {stopped.length} stopped
            </span>
          </div>
          <div className="prompt-queue-items flex flex-col gap-1 max-h-[30vh] overflow-y-auto">
            {stopped.map(item => (
              <div
                key={item.id}
                className="prompt-queue-item prompt-queue-item-stopped flex items-center gap-2 px-2 py-1.5 border border-dashed border-nim rounded text-[13px] opacity-70"
              >
                <PromptSender prompt={item} />
                <span className="prompt-queue-text flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-nim-muted line-through" title={item.prompt}>{item.prompt}</span>
                {item.attachments && item.attachments.length > 0 && (
                  <AttachmentIndicator attachments={item.attachments} />
                )}
                {onEditStopped && (
                  <button
                    className={`prompt-queue-edit shrink-0 h-5 flex items-center justify-center bg-transparent border-none rounded text-nim-muted cursor-pointer leading-none transition-all duration-150 hover:bg-nim-hover hover:text-nim-primary ${item.widgetSender || item.panelSender || item.mcpAppSender ? 'px-1.5 text-[11px] whitespace-nowrap' : 'w-5 p-0 text-sm'}`}
                    onClick={() => onEditStopped(item.id, item.prompt)}
                    title={item.widgetSender || item.panelSender || item.mcpAppSender ? 'Put this text in the input to send as your own message' : 'Put this prompt back in the input'}
                    type="button"
                  >
                    {item.widgetSender || item.panelSender || item.mcpAppSender ? 'Edit as your message' : '\u270E'}
                  </button>
                )}
                {onDismissStopped && (
                  <button
                    className="prompt-queue-cancel shrink-0 w-5 h-5 flex items-center justify-center bg-transparent border-none rounded text-nim-muted cursor-pointer text-lg leading-none p-0 transition-all duration-150 hover:bg-nim-hover hover:text-nim-primary"
                    onClick={() => onDismissStopped(item.id)}
                    title="Dismiss"
                    type="button"
                  >
                    ×
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
