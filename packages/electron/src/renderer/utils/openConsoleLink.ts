/**
 * Open a console link's target in this window, per `planConsoleLinkOpen`.
 * Returns false when the link belongs in the browser instead.
 */
import { store } from '@nimbalyst/runtime/store';
import { buildCollabUri } from '@nimbalyst/collab-protocol';
import { trackerItemByReferenceKeyAtom } from '@nimbalyst/runtime/plugins/TrackerPlugin/trackerDataAtoms';
import {
  setTrackerReferenceHomeScope,
  setTrackerReferenceHrefBuilder,
} from '@nimbalyst/runtime/plugins/TrackerLinkPlugin/trackerReferenceHref';
import type { CollabArtifactRef, CollabOpenOptions, CollabScope } from '@nimbalyst/collab-client/core';

import {
  activeCollabScopeAtom,
  getElectronCollabHost,
  getPersonalCollabHost,
} from '../store/atoms/collabDocuments';
import { activeWorkspacePathAtom } from '../store/atoms/openProjects';
import { setWindowModeAtom } from '../store/atoms/windowMode';
import { errorNotificationService } from '../services/ErrorNotificationService';
import { openSharedDocumentInTab } from './openSharedDocumentInTab';
import { planConsoleLinkOpen, trackerReferenceLinkFor } from './consoleLinkPlan';
import { revealEditorPosition } from '../components/TabEditor/editorRevealCommand';
import { PERSONAL_PAGE_TAB_PREFIX } from '../contexts/TabsContext';

const SOURCE = 'deep_link';

type PageRef = { kind: 'tracker'; id: string } | { kind: 'type'; id: string };

function artifactRef(page: PageRef, scope: CollabScope): CollabArtifactRef {
  return page.kind === 'tracker' ? { kind: 'tracker', scope, trackerId: page.id } : { kind: 'type', scope, typeId: page.id };
}

/** Opens an item or type as a page: through the team host when there is a team and it is not personal, else the personal host. */
function openPage(page: PageRef, personal: boolean, workspacePath: string | null, options?: CollabOpenOptions): void {
  store.set(setWindowModeAtom, 'collab');
  const scope = store.get(activeCollabScopeAtom);
  if (scope && !personal) {
    getElectronCollabHost(scope).openArtifact(artifactRef(page, scope), SOURCE, options);
    return;
  }
  if (!workspacePath) return;
  const host = getPersonalCollabHost(workspacePath);
  void host.resolveScope().then((personalScope) => {
    host.openArtifact(artifactRef(page, personalScope), SOURCE, options);
  });
}

function activeTeam(): { orgId: string; teamProjectId: string } | null {
  const scope = store.get(activeCollabScopeAtom);
  const teamProjectId = scope?.indexConfig.teamProjectId;
  return scope && teamProjectId ? { orgId: scope.orgId, teamProjectId } : null;
}

/**
 * New typed-page references in this window's editors are written as console
 * links (`trackerReferenceLinkFor`), read from the active team at the moment
 * the reference is created. The same team is the project references resolve
 * in: a link to another project's item shows as an external link.
 */
export function installTrackerReferenceLinks(): () => void {
  setTrackerReferenceHrefBuilder((referenceKey) =>
    trackerReferenceLinkFor(referenceKey, activeTeam(), store.get(trackerItemByReferenceKeyAtom(referenceKey))));
  const publishHomeScope = () => {
    const team = activeTeam();
    setTrackerReferenceHomeScope(team ? { orgId: team.orgId, projectId: team.teamProjectId } : null);
  };
  publishHomeScope();
  const unsubscribe = store.sub(activeCollabScopeAtom, publishHomeScope);
  return () => {
    unsubscribe();
    setTrackerReferenceHrefBuilder(null);
    setTrackerReferenceHomeScope(undefined);
  };
}

/** `options`: a click on a link in a page shown in Pages, which navigates like any page link there. */
export function openConsoleLinkInWindow(href: string, options?: CollabOpenOptions): boolean {
  const workspacePath = store.get(activeWorkspacePathAtom);
  const team = activeTeam();
  const plan = planConsoleLinkOpen(href, {
    team,
    resolveItem: (itemRef) => store.get(trackerItemByReferenceKeyAtom(itemRef))?.id ?? null,
  });
  if (!plan || plan.action === 'browser') return false;

  switch (plan.action) {
    case 'team-document': {
      // Arm the heading reveal before the tab opens: the request is held as
      // pending and replayed once the document's editor registers (#2084).
      // A team document's tab is keyed by its collab URI.
      if (plan.anchor && team) {
        revealEditorPosition(buildCollabUri(team.orgId, plan.documentId), { anchor: plan.anchor });
      }
      return openSharedDocumentInTab(plan.documentId, SOURCE, options);
    }
    case 'item':
      // A key resolves in either store; the team host opens team and personal items alike.
      openPage({ kind: 'tracker', id: plan.itemId }, false, workspacePath, options);
      return true;
    case 'type':
      openPage({ kind: 'type', id: plan.typeId }, plan.personal, workspacePath, options);
      return true;
    case 'personal-page': {
      if (!workspacePath) return false;
      // A personal page opens either as its markdown file tab or as a
      // `personal://` tab; arm the heading reveal on both keys (#2084) and
      // let the editor that actually mounts drain the one it owns. An
      // unclaimed request expires on its own.
      if (plan.anchor) {
        revealEditorPosition(`${PERSONAL_PAGE_TAB_PREFIX}${plan.pageId}`, { anchor: plan.anchor });
        try {
          const filePath = getPersonalCollabHost(workspacePath).source().filePathsById().get(plan.pageId);
          if (filePath) revealEditorPosition(filePath, { anchor: plan.anchor });
        } catch {
          // The local source is not readable: the page still opens, at the top.
        }
      }
      const host = getPersonalCollabHost(workspacePath);
      void host.resolveScope().then((personalScope) => {
        store.set(setWindowModeAtom, 'collab');
        host.openArtifact({ kind: 'document', scope: personalScope, documentId: plan.pageId, teamProjectId: null }, SOURCE, options);
      });
      return true;
    }
    case 'session':
      window.dispatchEvent(new CustomEvent('open-ai-session', { detail: { sessionId: plan.sessionId, workspacePath } }));
      return true;
    case 'missing':
      errorNotificationService.showWarning(
        plan.what === 'view' ? 'View not available' : 'Page not in this project',
        plan.what === 'view'
          ? 'This list is not available to open on its own.'
          : 'The page this link points at is not in this project.',
        { duration: 6000 },
      );
      return true;
  }
}
