import fs from 'fs';
import path from 'path';
import { app } from 'electron';
import type { OnDemandAgentId } from '@nimbalyst/runtime/host/hostEnvironment';
import type { AgentPackage } from './installAgentPackage';

let cached: Partial<Record<OnDemandAgentId, AgentPackage>> | undefined;

/** The agents this build downloads instead of bundling. `build/on-demand-agents.js` writes on-demand-agents.json. */
function readOnDemandAgents(): Partial<Record<OnDemandAgentId, AgentPackage>> {
  if (!cached) {
    const file = path.join(process.resourcesPath ?? '', 'on-demand-agents.json');
    cached = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  }
  return cached!;
}

export function getOnDemandAgent(id: OnDemandAgentId): AgentPackage | undefined {
  return readOnDemandAgents()[id];
}

/** Where the version this build needs is installed. Undefined when the agent is bundled. */
export function onDemandAgentDir(id: OnDemandAgentId): string | undefined {
  const agent = getOnDemandAgent(id);
  return agent && path.join(app.getPath('userData'), 'agents', id, agent.version);
}
