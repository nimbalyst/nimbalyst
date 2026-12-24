import { DashboardEditor } from './DashboardEditor';
import './styles.css';

export const components = {
  DashboardEditor,
};

export async function activate(): Promise<void> {
  // The dashboard view and its policy belong to the host. This extension only
  // registers the editor for *.dashboard.html.
}

export async function deactivate(): Promise<void> {
  // No-op.
}
