/**
 * The `dashboard` page type's editor: a Team or Personal copy of a
 * `*.dashboard.html` file, shown as its Monaco source and never run.
 *
 * A dashboard runs only in the desktop dashboard viewer, which opens a project
 * file in an isolated frame with no network. A page has no such viewer, and
 * the html page editor's sandbox allows remote assets and popups, so this
 * editor keeps the source readable and editable (bound to the page's Y.Text
 * when shared, through the host when local) and renders none of it. Embedded
 * in another page it is a placeholder.
 */

import React from 'react';
import type { EditorHostProps } from '@nimbalyst/runtime';
import { MonacoEditor, type MonacoEditorCollabConfig } from '@nimbalyst/runtime/editors/MonacoEditor';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { HTML_PAGE_TEXT_FIELD } from '@nimbalyst/runtime/ui/htmlEmbed/htmlPageCodec';

import './HtmlPageEditor.css';

const COLLAB_CONFIG: MonacoEditorCollabConfig = { textField: HTML_PAGE_TEXT_FIELD };

export function DashboardSourcePageEditor({ host }: EditorHostProps): React.ReactElement {
  if (host.embedded) {
    return (
      <div className="dashboard-source-page-editor dashboard-source-page-editor--embedded flex items-center gap-2 px-3 py-2 text-sm text-nim-muted" role="note" data-testid="dashboard-source-page-placeholder">
        <MaterialSymbol icon="dashboard" size={16} />
        <span>{host.fileName} is a dashboard. Open the page to see its source.</span>
      </div>
    );
  }
  return (
    <div className="dashboard-source-page-editor html-page-editor html-page-editor--source flex flex-col" data-testid="dashboard-source-page-editor">
      <div className="dashboard-source-page-editor__notice flex shrink-0 items-center gap-2 px-3 py-1.5 text-xs text-nim-muted" role="note">
        <MaterialSymbol icon="dashboard" size={16} />
        <span>Dashboard source. A dashboard runs only when its project file is opened in the Nimbalyst desktop app.</span>
      </div>
      <div className="html-page-editor__source">
        <MonacoEditor host={host} fileName={host.fileName} collab={COLLAB_CONFIG} />
      </div>
    </div>
  );
}
