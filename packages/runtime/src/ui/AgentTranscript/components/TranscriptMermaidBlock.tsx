/**
 * A `mermaid` fence in an agent message, drawn as a diagram (#1904).
 *
 * Uses the editor's Mermaid renderer (`mermaidRender.ts`), which imports
 * mermaid on first use, so the transcript bundle does not carry it. While the
 * fence is still open (the message is streaming) the block shows the source
 * and does not try to render. A diagram that fails to parse shows its source
 * and the parse error.
 */

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { isDarkThemeAtom } from '../../../store/atoms/theme';
import { renderMermaid, mermaidErrorMessage } from '../../../editor/plugins/MermaidPlugin/mermaidRender';
import { MermaidDiagramModal } from '../../../editor/plugins/MermaidPlugin/MermaidDiagramModal';

interface TranscriptMermaidBlockProps {
  source: string;
  /** False while the fence has no closing line yet (the message is streaming). */
  closed: boolean;
}

type RenderState =
  | { status: 'idle' }
  | { status: 'rendering' }
  | { status: 'rendered'; svg: string; source: string; dark: boolean }
  | { status: 'error'; message: string };

let renderCounter = 0;

// Virtualized rows remount with source text until Mermaid finishes. Keep the
// previous box stable without reusing SVG ids across concurrent diagrams.
const diagramSizes = new Map<string, { width: number; height: number; dark: boolean }>();

const BUTTON_CLASS =
  'rounded border border-[var(--nim-border)] bg-[var(--nim-bg)] px-2 py-0.5 text-xs text-[var(--nim-text-muted)] cursor-pointer hover:bg-[var(--nim-bg-hover)] hover:text-[var(--nim-text)] disabled:opacity-50 disabled:cursor-not-allowed';

export const TranscriptMermaidBlock: React.FC<TranscriptMermaidBlockProps> = ({ source, closed }) => {
  const isDark = useAtomValue(isDarkThemeAtom);
  const [state, setState] = useState<RenderState>({ status: 'idle' });
  const [showSource, setShowSource] = useState(false);
  const [isLargeOpen, setIsLargeOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const blockRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const block = blockRef.current;
    if (!block || !closed || showSource || state.status === 'error') return;
    const observeSize = (onResize: () => void) => {
      if (typeof ResizeObserver === 'undefined') return undefined;
      const observer = new ResizeObserver(onResize);
      observer.observe(block);
      return () => observer.disconnect();
    };
    if (state.status === 'rendered') {
      if (state.source !== source || state.dark !== isDark) return;
      const remember = () => {
        const { width, height } = block.getBoundingClientRect();
        // A hidden transcript measures zero.
        if (!width) return;
        diagramSizes.delete(source);
        if (diagramSizes.size >= 64) diagramSizes.delete(diagramSizes.keys().next().value!);
        diagramSizes.set(source, { width, height, dark: isDark });
      };
      remember();
      return observeSize(remember);
    }
    const { width } = block.getBoundingClientRect();
    const size = diagramSizes.get(source);
    if (!width || !size || size.width !== width || size.dark !== isDark) return;
    block.style.height = `${size.height}px`;
    const release = () => { block.style.height = ''; };
    const stopObserving = observeSize(() => {
      if (block.getBoundingClientRect().width !== width) release();
    });
    return () => {
      stopObserving?.();
      release();
    };
  }, [source, closed, isDark, showSource, state]);

  useEffect(() => {
    if (!closed) {
      setState({ status: 'idle' });
      return;
    }
    let cancelled = false;
    setState({ status: 'rendering' });
    const elementId = `transcript_mermaid_${++renderCounter}`;
    renderMermaid(elementId, source, isDark, containerRef.current)
      .then(({ svg }) => {
        if (!cancelled) setState({ status: 'rendered', svg, source, dark: isDark });
      })
      .catch((err) => {
        if (!cancelled) setState({ status: 'error', message: mermaidErrorMessage(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [source, closed, isDark]);

  const svg = state.status === 'rendered' ? state.svg : null;
  const showDiagram = svg !== null && !showSource;

  return (
    <div
      ref={blockRef}
      className="transcript-mermaid-block my-2 overflow-hidden rounded-md border border-[var(--nim-border)] bg-[var(--nim-bg)]"
      data-testid="transcript-mermaid-block"
      data-state={closed ? state.status : 'streaming'}
    >
      <div className="transcript-mermaid-header flex items-center gap-2 border-b border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] px-3 py-1.5">
        <span className="flex-1 text-xs font-medium text-[var(--nim-text-muted)]">Mermaid</span>
        {svg !== null && (
          <>
            <button
              type="button"
              className={BUTTON_CLASS}
              data-testid="transcript-mermaid-toggle"
              onClick={() => setShowSource(v => !v)}
            >
              {showSource ? 'Diagram' : 'Source'}
            </button>
            <button
              type="button"
              className={BUTTON_CLASS}
              data-testid="transcript-mermaid-open-larger"
              onClick={() => setIsLargeOpen(true)}
            >
              Open larger
            </button>
          </>
        )}
      </div>
      {state.status === 'error' && (
        <div
          className="transcript-mermaid-error border-b border-[var(--nim-border)] bg-[color-mix(in_srgb,var(--nim-error)_10%,var(--nim-bg))] px-3 py-2 text-xs text-[var(--nim-error)]"
          data-testid="transcript-mermaid-error"
        >
          <strong className="mr-1">Diagram error:</strong>
          <span className="whitespace-pre-wrap break-words font-mono select-text">{state.message}</span>
        </div>
      )}
      {showDiagram ? (
        <div
          className="transcript-mermaid-diagram overflow-x-auto p-4 [&_svg]:mx-auto [&_svg]:block"
          data-testid="transcript-mermaid-diagram"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <pre
          className="transcript-mermaid-source m-0 overflow-x-auto bg-[var(--nim-bg-tertiary)] p-3 font-mono text-[0.8125rem] leading-normal text-[var(--nim-text)] select-text"
          data-testid="transcript-mermaid-source"
        >
          <code>{source}</code>
        </pre>
      )}
      {/* Sizing host: mermaid measures text against this width. */}
      <div ref={containerRef} className="transcript-mermaid-measure h-0 w-full overflow-hidden" aria-hidden />
      <MermaidDiagramModal svg={svg} isOpen={isLargeOpen} onClose={() => setIsLargeOpen(false)} />
    </div>
  );
};
