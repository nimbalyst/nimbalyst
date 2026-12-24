import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { DocumentModelRegistry } from '../../../services/document-model/DocumentModelRegistry';
import { TabsProvider, useTabsActions } from '../../../contexts/TabsContext';
import { TabContent } from '../../TabContent/TabContent';
import { retryRunSheetLookup, type RunSheetLookup } from '../../../store/atoms/runSheet';

interface ProgressProps {
  workspacePath: string;
  sessionId: string | null;
  lookup: RunSheetLookup;
  visible: boolean;
}

/** Reuse the file editor's load, save, conflict and close lifecycle. The
 * private, non-persistent slot never changes Files placement or tab order. */
function SheetDocument({ filePath, workspacePath, onDirtyChange, discarded, getDraft }: {
  filePath: string;
  workspacePath: string;
  onDirtyChange: (dirty: boolean) => void;
  discarded: React.RefObject<boolean>;
  getDraft: React.MutableRefObject<(() => string) | null>;
}) {
  const { addTab } = useTabsActions();
  useEffect(() => {
    addTab(filePath);
    return () => {
      void window.electronAPI.invoke('stop-watching-file', filePath).catch(console.error);
    };
  }, [addTab, filePath]);
  return <TabContent
    workspaceId={workspacePath}
    saveOnlyWhenFocused
    discarded={discarded}
    onDirtyChange={onDirtyChange}
    onGetContentReady={(_, read) => { getDraft.current = read; }}
  />;
}

export function OverviewPanel({ workspacePath, sessionId, lookup, visible }: ProgressProps) {
  const [mounted, setMounted] = useState<string | null>(null);
  const confirmed = lookup.status === 'found' && !lookup.stale ? lookup.filePath : null;

  const discarded = useRef(false);
  useEffect(() => { discarded.current = false; }, [mounted]);
  const [dirty, setDirty] = useState(false);
  const [failed, setFailed] = useState(false);
  const getDraft = useRef<(() => string) | null>(null);
  const settled = (lookup.status === 'found' || lookup.status === 'none') && !lookup.stale;
  const retiring = !!mounted && settled && confirmed !== mounted;

  // Stay attached through lookups, sibling changes, and a failed save. A
  // hidden editor still participates in quit and deferred sync.
  useEffect(() => {
    if (retiring && dirty && mounted) {
      let cancelled = false;
      void Promise.resolve(DocumentModelRegistry.get(mounted)?.flushDirtyEditors()).then(() => {
        if (!cancelled) setFailed(true);
      });
      return () => { cancelled = true; };
    }
    setFailed(false);
    if (retiring || (visible && confirmed)) setMounted(visible ? confirmed : null);
    return undefined;
  }, [confirmed, dirty, mounted, retiring, visible]);

  return (
    <>
      {mounted && (
        <div className="overview-sheet h-full min-h-0" hidden={!visible || mounted !== confirmed}>
          <TabsProvider key={mounted} workspacePath={workspacePath} disablePersistence>
            <SheetDocument filePath={mounted} workspacePath={workspacePath} onDirtyChange={setDirty} discarded={discarded} getDraft={getDraft} />
          </TabsProvider>
        </div>
      )}
      {retiring && failed && dirty && mounted && createPortal(
        <div className="fixed inset-0 z-[10000] grid place-items-center bg-black/40">
          <div role="alertdialog" aria-label="Unsaved run sheet" className="w-[min(36rem,90vw)] rounded-lg bg-nim-secondary text-nim p-4 shadow-xl">
            <strong>The previous run sheet has unsaved changes.</strong>
            <p className="break-all text-xs">{mounted}</p>
            <p>Copy the draft before discarding it, or return to the previous session to resolve the conflict.</p>
            <textarea className="w-full h-48" readOnly value={getDraft.current?.() ?? ''} />
            <div className="flex gap-3 justify-end mt-2">
              <button type="button" onClick={() => { discarded.current = true; setDirty(false); }}>Discard draft</button>
              <button type="button" onClick={() => setFailed(false)}>Keep draft</button>
            </div>
          </div>
        </div>, document.body
      )}
      {retiring && dirty && !failed && visible && (
        <button type="button" onClick={() => setFailed(true)}>Resolve the previous run sheet draft</button>
      )}
      {visible && !confirmed && !retiring && (
        <div className="flex h-full items-center justify-center gap-2 text-sm text-nim-muted">
          {lookup.status === 'error' && sessionId ? <>
            Could not read the run sheet.
            <button type="button" onClick={() => retryRunSheetLookup({ workspacePath, sessionId })}>Retry</button>
          </> : 'Looking for a run sheet…'}
        </div>
      )}
    </>
  );
}
