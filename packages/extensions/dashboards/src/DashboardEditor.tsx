import type { JSX } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DashboardViewHandle, EditorHostProps } from '@nimbalyst/extension-sdk';
import { useEditorLifecycle } from '@nimbalyst/extension-sdk';

type ViewStatus = 'loading' | 'preview' | 'unavailable' | 'error';

/**
 * Editor for `*.dashboard.html`.
 *
 * The page runs only in the host-owned isolated view (`host.mountDashboardView`).
 * A host without it (an embed, transcript preview, offscreen render, mobile or
 * web) gets an inert placeholder: this editor never renders the HTML another
 * way. Each content change destroys the previous frame before the next one
 * mounts. Source mode is the host's Monaco toggle.
 */
export function DashboardEditor({ host }: EditorHostProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<DashboardViewHandle | null>(null);
  const [status, setStatus] = useState<ViewStatus>(host.mountDashboardView ? 'loading' : 'unavailable');
  const [failure, setFailure] = useState<string | null>(null);

  const show = useCallback((html: string) => {
    const container = containerRef.current;
    viewRef.current?.dispose();
    viewRef.current = null;
    if (!container || !host.mountDashboardView) {
      setStatus('unavailable');
      return;
    }
    // The host reads the file itself; the loaded text only says when to remount.
    void html;
    const view = host.mountDashboardView(container, { title: host.fileName });
    viewRef.current = view;
    setStatus('loading');
    setFailure(null);
    view.ready.then(
      () => { if (viewRef.current === view) setStatus('preview'); },
      (error: unknown) => {
        if (viewRef.current !== view) return;
        setStatus('error');
        setFailure(error instanceof Error ? error.message : 'This dashboard cannot be previewed.');
      },
    );
  }, [host]);

  const { error: loadError } = useEditorLifecycle<string>(host, {
    applyContent: show,
    parse: (raw: string) => raw,
    serialize: (raw: string) => raw,
  });

  useEffect(() => () => {
    viewRef.current?.dispose();
    viewRef.current = null;
  }, []);

  const message = loadError ? loadError.message : failure;

  return (
    <div className="nim-dashboard-editor" data-testid="dashboard-editor" data-dashboard-status={status}>
      {status === 'unavailable' ? (
        <div className="nim-dashboard-placeholder" data-testid="dashboard-placeholder">
          <p>Dashboards preview only in a Nimbalyst desktop tab.</p>
          <p className="nim-dashboard-placeholder-hint">Open {host.fileName} to see it.</p>
        </div>
      ) : null}
      {message ? (
        <div className="nim-dashboard-placeholder nim-dashboard-error" role="alert" data-testid="dashboard-error">
          <p>{message}</p>
        </div>
      ) : null}
      <div ref={containerRef} className="nim-dashboard-frame" data-testid="dashboard-frame-container" />
    </div>
  );
}
