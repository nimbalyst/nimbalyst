/**
 * The `html` page type's editor registration, and the lookup page hosts use
 * so that a shared or personal `.html` page opens in it.
 *
 * It is deliberately not in `customEditorRegistry`: the Browser extension
 * owns `.html` for workspace files opened in a tab, and that stays as it is.
 * Only a page whose document type is `html` gets this editor.
 */

import { lazy, Suspense, createElement } from 'react';
import type { EditorHostProps } from '@nimbalyst/runtime';
import { DASHBOARD_PAGE_DOCUMENT_TYPE, DASHBOARD_PAGE_FILE_EXTENSION, HTML_PAGE_DOCUMENT_TYPE } from '@nimbalyst/runtime/ui/htmlEmbed/htmlPageCodec';

import type { CustomEditorRegistration } from '../CustomEditors/types';
import { customEditorRegistry } from '../CustomEditors';
import { DASHBOARD_PAGE_EDITOR_COMPONENT, DASHBOARD_PAGE_EDITOR_ID, HTML_PAGE_EDITOR_COMPONENT, HTML_PAGE_EDITOR_ID } from './htmlPageEditorId';

export { DASHBOARD_PAGE_EDITOR_COMPONENT, DASHBOARD_PAGE_EDITOR_ID, HTML_PAGE_EDITOR_COMPONENT, HTML_PAGE_EDITOR_ID };

const LazyHtmlPageEditor = lazy(async () => ({ default: (await import('./HtmlPageEditor')).HtmlPageEditor }));

function HtmlPageEditorLoader(props: EditorHostProps) {
  return createElement(
    Suspense,
    { fallback: createElement('div', { className: 'html-page-editor html-page-editor--pending' }) },
    createElement(LazyHtmlPageEditor, props),
  );
}

export const HTML_PAGE_EDITOR_REGISTRATION: CustomEditorRegistration = {
  extensions: ['.html'],
  component: HtmlPageEditorLoader,
  name: 'HTML page',
  extensionId: HTML_PAGE_EDITOR_ID,
  componentName: HTML_PAGE_EDITOR_COMPONENT,
  supportsSourceMode: false,
  showDocumentHeader: false,
  collaboration: { supported: true, awarenessFields: [] },
};

const LazyDashboardSourcePageEditor = lazy(async () => ({ default: (await import('./DashboardSourcePageEditor')).DashboardSourcePageEditor }));

function DashboardSourcePageEditorLoader(props: EditorHostProps) {
  return createElement(
    Suspense,
    { fallback: createElement('div', { className: 'dashboard-source-page-editor dashboard-source-page-editor--pending' }) },
    createElement(LazyDashboardSourcePageEditor, props),
  );
}

/**
 * The `dashboard` page type's editor: source only. Like the HTML page editor
 * it is not in `customEditorRegistry`; the Dashboards extension owns
 * `.dashboard.html` for project files opened in a tab.
 */
export const DASHBOARD_PAGE_EDITOR_REGISTRATION: CustomEditorRegistration = {
  extensions: ['.dashboard.html'],
  component: DashboardSourcePageEditorLoader,
  name: 'Dashboard source',
  extensionId: DASHBOARD_PAGE_EDITOR_ID,
  componentName: DASHBOARD_PAGE_EDITOR_COMPONENT,
  supportsSourceMode: false,
  showDocumentHeader: false,
  collaboration: { supported: true, awarenessFields: [] },
};

/**
 * The editor for a page: the dashboard source editor for a `dashboard` page,
 * the HTML page editor for an `html` page (or one recorded as edited by
 * either), otherwise whatever claims the file name.
 */
export function findPageEditorRegistration(
  lookupName: string,
  page: { documentType?: string | null; editorId?: string | null; fileExtension?: string | null },
): CustomEditorRegistration | undefined {
  // Checked first: a dashboard page never reaches a viewer that runs it. A
  // page recorded with the dashboard extension counts even under a stale
  // `html` type. The title is never consulted.
  if (
    page.documentType === DASHBOARD_PAGE_DOCUMENT_TYPE ||
    page.editorId === DASHBOARD_PAGE_EDITOR_ID ||
    page.fileExtension?.trim().toLowerCase() === DASHBOARD_PAGE_FILE_EXTENSION
  ) {
    return DASHBOARD_PAGE_EDITOR_REGISTRATION;
  }
  if (page.documentType === HTML_PAGE_DOCUMENT_TYPE || page.editorId === HTML_PAGE_EDITOR_ID) {
    return HTML_PAGE_EDITOR_REGISTRATION;
  }
  return customEditorRegistry.findRegistrationForFile(lookupName);
}
