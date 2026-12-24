export const MCP_APP_HOST = 'mcp-app';
export const MCP_APP_SHELL = 'nim-preview://mcp-app/shell';

interface FrameLocation {
  url: string;
}

export function isMcpAppFrame(frame: FrameLocation | null | undefined): boolean {
  const url = frame?.url;
  return !!url && (url === MCP_APP_SHELL || url.startsWith(`${MCP_APP_SHELL}?`));
}

export function shouldBlockMcpAppNavigation(
  details: { frame: FrameLocation | null; initiator?: FrameLocation | null },
  boundFrame: boolean,
): boolean {
  return boundFrame || isMcpAppFrame(details.frame) || isMcpAppFrame(details.initiator);
}
