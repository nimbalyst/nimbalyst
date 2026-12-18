/**
 * Dashboards backend module. The host (Electron main) calls `readReport` for
 * an alias the user approved, with the report path the user chose. Nothing
 * here is reachable from a dashboard page or an agent.
 */
import { readReport } from './backend/readReport';

export async function activate() {
  return {
    methods: {
      readReport,
    },
  };
}
