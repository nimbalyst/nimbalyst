/**
 * Settle which session and project an MCP connection acts for: what the token
 * says, with the URL only allowed to agree. See mcpAuth.ts for the principals.
 */

import { AISessionsRepository } from "@nimbalyst/runtime/storage/repositories/AISessionsRepository";
import { isDirectoryInsideWorkspace, sameWorkspaceIdentity, settleConnectionWorkspace } from "../utils/workspaceIdentity";
import type { McpPrincipal } from "./mcpAuth";

export type McpConnectionIdentity =
  | { ok: true; workspacePath: string | undefined; sessionId: string | undefined }
  | { ok: false; reason: string };

const refuse = (reason: string): McpConnectionIdentity => ({ ok: false, reason });

export async function identifyMcpConnection(
  principal: McpPrincipal,
  claimed: { workspacePath?: string; sessionId?: string },
): Promise<McpConnectionIdentity> {
  if (principal.kind === "app") return { ok: true, workspacePath: claimed.workspacePath, sessionId: claimed.sessionId };

  // Keep the URL's spelling: windows and tool lookups are keyed by it. It is
  // settled as it is accepted, so a link re-pointed later does not move the
  // connection to another project.
  let workspacePath = claimed.workspacePath ?? (principal.workspacePath || undefined);
  if (claimed.workspacePath && principal.workspacePath) {
    const accepted = settleConnectionWorkspace(principal.workspacePath, claimed.workspacePath);
    if (accepted === null) return refuse("This token belongs to a different project");
    workspacePath = accepted;
  }

  if (principal.kind === "session") {
    if (claimed.sessionId && claimed.sessionId !== principal.sessionId) {
      return refuse("This token belongs to a different session");
    }
    return { ok: true, workspacePath, sessionId: principal.sessionId };
  }

  if (claimed.sessionId) {
    const session = await AISessionsRepository.get(claimed.sessionId);
    if (session?.workspacePath && !sameWorkspaceIdentity(session.workspacePath, principal.workspacePath)) {
      return refuse("That session belongs to a different project");
    }
  }
  return { ok: true, workspacePath, sessionId: claimed.sessionId };
}

/**
 * Settle the session and directory a CLI permission hook is asking for. Null
 * when it names a Nimbalyst session other than the caller's, or for a project
 * token, one of another project.
 */
export async function identifyPermissionRequest(
  principal: McpPrincipal,
  claimed: { sessionId: string; cwd?: string },
): Promise<{ sessionId: string; cwd: string | undefined } | null> {
  if (principal.kind === "app") return { sessionId: claimed.sessionId, cwd: claimed.cwd };
  // The directory picks the permission mode, so one outside the project falls
  // back to the project instead of borrowing that directory's trust.
  const cwd = claimed.cwd && isDirectoryInsideWorkspace(claimed.cwd, principal.workspacePath)
    ? claimed.cwd
    : principal.workspacePath || claimed.cwd;

  if (principal.kind === "workspace") {
    const identity = await identifyMcpConnection(principal, { sessionId: claimed.sessionId });
    return identity.ok ? { sessionId: claimed.sessionId, cwd } : null;
  }
  // The CLI starts reporting an id of its own after /clear or --resume. That is
  // still this session; only another known session is a mismatch.
  if (claimed.sessionId !== principal.sessionId && (await AISessionsRepository.get(claimed.sessionId))) return null;
  return { sessionId: principal.sessionId, cwd };
}
