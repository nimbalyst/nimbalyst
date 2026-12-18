import { createContext, type ComponentType, type ReactNode } from 'react';

export interface McpAppToolCardProps {
  workspacePath: string;
  sessionId: string;
  callId: string;
  toolName: string;
  enabled?: boolean;
  resultText: string | null;
  fallback: ReactNode;
}

export const McpAppToolCardContext = createContext<{
  Card: ComponentType<McpAppToolCardProps>;
  enabled: boolean;
} | null>(null);
