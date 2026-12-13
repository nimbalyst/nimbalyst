import React from 'react';

import { SharedLinksPanel } from '../../GlobalSettings/panels/SharedLinksPanel';
import { SyncPanel } from '../../GlobalSettings/panels/SyncPanel';
import { MobileAppPanel } from '../../MobileApp/MobileAppPanel';

/**
 * One Account nav item, one panel. These used to be a single stacked panel
 * (SyncPanel section="all" + SharedLinksPanel) behind every account route,
 * which double-headed the screen ("Account" over "Account & Sync"). Each panel
 * below renders exactly one page and supplies its own title.
 */

export function AccountSettingsPanel() {
  return (
    <section className="account-settings-panel" data-testid="account-settings-panel" data-component="AccountSettingsPanel">
      <SyncPanel />
    </section>
  );
}

/**
 * Mobile App (Application scope since it left Account) owns pairing, paired
 * devices (the former Devices route) and which projects reach the phone.
 * `workspacePath` is the current project, marked in the project list.
 */
export function MobileAppSettingsPanel({ workspacePath }: { workspacePath?: string | null }) {
  return (
    <section className="mobile-app-settings-panel" data-testid="mobile-app-settings-panel" data-component="MobileAppSettingsPanel">
      <MobileAppPanel workspacePath={workspacePath} />
    </section>
  );
}

export function AccountSharedLinksSettingsPanel() {
  return (
    <section className="account-shared-links-settings-panel" data-testid="account-shared-links-settings-panel" data-component="AccountSharedLinksSettingsPanel">
      <SharedLinksPanel />
    </section>
  );
}
