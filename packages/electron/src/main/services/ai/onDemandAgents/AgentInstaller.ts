import type { OnDemandAgentId } from '@nimbalyst/runtime/host/hostEnvironment';
import type { AgentInstallState } from '../../../../shared/agentReadiness';

export interface AgentInstallerDeps {
  isOnDemand: (id: OnDemandAgentId) => boolean;
  install: (id: OnDemandAgentId, onProgress: (percent: number) => void) => Promise<void>;
  onChange: () => void;
  onInstalled: (id: OnDemandAgentId) => void;
  log: (message: string, error: unknown) => void;
}

/** Tracks agent downloads so every window shows the same progress. */
export class AgentInstaller {
  private readonly states = new Map<string, AgentInstallState>();

  constructor(private readonly deps: AgentInstallerDeps) {}

  /** Undefined when this build bundles the agent. */
  getState(id: string): AgentInstallState | undefined {
    return this.isOnDemand(id) ? this.states.get(id) ?? { phase: 'available' } : undefined;
  }

  /** Does nothing while the agent is already being installed. */
  async install(id: string): Promise<void> {
    if (!this.isOnDemand(id)) throw new Error(`Agent "${id}" cannot be installed on demand`);
    if (this.states.get(id)?.phase === 'installing') return;
    let shown = 0;
    this.setState(id, { phase: 'installing', percent: 0 });
    try {
      await this.deps.install(id, (percent) => {
        if (percent === shown) return;
        shown = percent;
        this.setState(id, { phase: 'installing', percent });
      });
      this.states.delete(id);
      this.deps.onInstalled(id);
    } catch (error) {
      this.deps.log(`[AgentInstaller] Installing ${id} failed:`, error);
      this.setState(id, { phase: 'failed', error: error instanceof Error ? error.message : String(error) });
    }
  }

  private isOnDemand(id: string): id is OnDemandAgentId {
    return (id === 'claude-code' || id === 'openai-codex') && this.deps.isOnDemand(id);
  }

  private setState(id: OnDemandAgentId, state: AgentInstallState): void {
    this.states.set(id, state);
    this.deps.onChange();
  }
}
