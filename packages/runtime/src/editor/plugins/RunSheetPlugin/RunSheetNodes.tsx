/**
 * Attaches the editor's React decorator to the React-free run sheet nodes in
 * `./RunSheetNodeCore.ts` and re-exports them.
 *
 * The blocks load on first use, so a page without one does not pay for them
 * on the editor's eager path.
 */

import React, { Suspense } from 'react';

import { RunSheetNodeDecorator } from './RunSheetNodeCore';

const RunSheetBlock = React.lazy(() => import('./RunSheetBlock').then((module) => ({ default: module.RunSheetBlock })));

RunSheetNodeDecorator.set((node) => (
  <Suspense fallback={<div className="run-sheet-block run-sheet-block--loading" contentEditable={false} />}>
    <RunSheetBlock kind={node.getKind()} source={node.__source} nodeKey={node.__key} />
  </Suspense>
));

export * from './RunSheetNodeCore';
