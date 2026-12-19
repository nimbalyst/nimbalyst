/**
 * The one dashboard write attribution of this install, for callers that must stay
 * light (the save-file handler). Main configures it at startup with the grant store
 * and the view reload (`installDashboardAgentWriteAttribution`). Until then there is
 * nothing to carry, and callers get null.
 *
 * Imports only the attribution module, which uses node built-ins: importing this
 * never loads the dashboard shell, extension host or git services.
 */
import {
  createDashboardWriteAttribution,
  type DashboardWriteAttribution,
  type DashboardWriteAttributionDeps,
} from './dashboardWriteAttribution';

let deps: DashboardWriteAttributionDeps | null = null;
let instance: DashboardWriteAttribution | null = null;

export function configureDashboardWriteAttribution(next: DashboardWriteAttributionDeps): void {
  deps = next;
  instance = null;
}

export function getDashboardWriteAttribution(): DashboardWriteAttribution | null {
  if (!deps) return null;
  instance ??= createDashboardWriteAttribution(deps);
  return instance;
}
