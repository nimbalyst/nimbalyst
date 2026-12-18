/**
 * IPC surface for the Cloudflare Sandboxes settings panel.
 *
 * Thin by design: every handler forwards to `CloudflareSandboxService`, which
 * already returns `CloudflareSandboxResponse<T>` and never rejects. The panel
 * therefore always receives a renderable result, and a raw subprocess error can
 * never escape into the renderer.
 */

import { app } from "electron";
import { safeHandle } from "../utils/ipcRegistry";
import { killInFlightHelpers } from "../services/cloudflareSandbox/sandboxControl";
import {
  CLOUDFLARE_SANDBOX_CHANNELS,
  type ConnectNodeRequest,
  type CreateProfileRequest,
  type DeleteDeploymentRequest,
  type DeployRequest,
  type DisconnectNodeRequest,
  type ListAccountsRequest,
  type NodeStatusRequest,
  type PlanDeploymentRequest,
  type StartRemoteSessionRequest,
  type StopRequest,
  type WakeRequest,
} from "../../shared/cloudflareSandbox";
import { getCloudflareSandboxService } from "../services/cloudflareSandbox/CloudflareSandboxService";
import {
  SELF_HOSTED_NODE_CHANNELS,
  type ExportSelfHostedNodeRequest,
  type RemoveSelfHostedNodeRequest,
} from "../../shared/selfHostedNode";
import { getSelfHostedNodeService } from "../services/selfHostedNode/selfHostedNode";

export function registerCloudflareSandboxHandlers(): void {
  app.on("will-quit", killInFlightHelpers);
  const service = () => getCloudflareSandboxService();

  safeHandle(CLOUDFLARE_SANDBOX_CHANNELS.getPrerequisites, () =>
    service().getPrerequisites()
  );

  safeHandle(CLOUDFLARE_SANDBOX_CHANNELS.listProfiles, () =>
    service().listProfiles()
  );

  safeHandle(
    CLOUDFLARE_SANDBOX_CHANNELS.createProfile,
    (_event, request: CreateProfileRequest) => service().createProfile(request)
  );

  safeHandle(
    CLOUDFLARE_SANDBOX_CHANNELS.listAccounts,
    (_event, request: ListAccountsRequest) => service().listAccounts(request)
  );

  safeHandle(
    CLOUDFLARE_SANDBOX_CHANNELS.planDeployment,
    (_event, request: PlanDeploymentRequest) =>
      service().planDeployment(request)
  );

  safeHandle(
    CLOUDFLARE_SANDBOX_CHANNELS.deploy,
    (_event, request: DeployRequest) => service().deploy(request)
  );

  safeHandle(CLOUDFLARE_SANDBOX_CHANNELS.getDeployment, () =>
    service().getDeployment()
  );

  safeHandle(CLOUDFLARE_SANDBOX_CHANNELS.wake, (_event, request: WakeRequest) =>
    service().wake(request)
  );

  safeHandle(CLOUDFLARE_SANDBOX_CHANNELS.stop, (_event, request: StopRequest) =>
    service().stop(request)
  );

  safeHandle(
    CLOUDFLARE_SANDBOX_CHANNELS.deleteDeployment,
    (_event, request: DeleteDeploymentRequest) =>
      service().deleteDeployment(request)
  );

  // The node channels take `workspacePath` explicitly rather than resolving a
  // "current workspace" from the sender: two windows on two workspaces share
  // one sandbox, and inferring which one they meant would silently connect the
  // node to the wrong repository. See ERROR_HANDLING.md.
  safeHandle(
    CLOUDFLARE_SANDBOX_CHANNELS.connectNode,
    (_event, request: ConnectNodeRequest) => service().connectNode(request)
  );

  safeHandle(
    CLOUDFLARE_SANDBOX_CHANNELS.nodeStatus,
    (_event, request: NodeStatusRequest) => service().nodeStatus(request)
  );

  safeHandle(
    CLOUDFLARE_SANDBOX_CHANNELS.disconnectNode,
    (_event, request: DisconnectNodeRequest) => service().disconnectNode(request)
  );

  safeHandle(
    CLOUDFLARE_SANDBOX_CHANNELS.startRemoteSession,
    (_event, request: StartRemoteSessionRequest) =>
      service().startRemoteSession(request)
  );

  // "Your own server": same grant, files exported for a machine the user owns.
  // Registered here because the panel that drives it lives next to the sandbox.
  safeHandle(SELF_HOSTED_NODE_CHANNELS.list, () =>
    getSelfHostedNodeService().list()
  );

  safeHandle(
    SELF_HOSTED_NODE_CHANNELS.export,
    (_event, request: ExportSelfHostedNodeRequest) =>
      getSelfHostedNodeService().exportBundle(request)
  );

  safeHandle(
    SELF_HOSTED_NODE_CHANNELS.remove,
    (_event, request: RemoveSelfHostedNodeRequest) =>
      getSelfHostedNodeService().remove(request)
  );
}
