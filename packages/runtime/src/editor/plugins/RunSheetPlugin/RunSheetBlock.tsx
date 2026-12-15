import React, { type JSX } from 'react';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import type { NodeKey } from 'lexical';

import { useEditorFindings } from './editorFindings';
import { FindingsBlock } from './FindingsBlock';
import type { RunSheetBlockKind } from './RunSheetNodeCore';
import { usePagePath } from './runSheetLive';
import { ShipBlock } from './ShipBlock';
import { StepsBlock } from './StepsBlock';
import './RunSheetBlocks.css';

export function RunSheetBlock({ kind, source, nodeKey }: { kind: RunSheetBlockKind; source: string; nodeKey: NodeKey }): JSX.Element {
  const [editor] = useLexicalComposerContext();
  const filePath = usePagePath(editor);
  const findings = useEditorFindings(editor, kind === 'steps');

  if (kind === 'steps') {
    return (
      <StepsBlock
        source={source}
        nodeKey={nodeKey}
        filePath={filePath}
        fixRounds={findings.fixRounds}
      />
    );
  }
  if (kind === 'findings') return <FindingsBlock source={source} nodeKey={nodeKey} filePath={filePath} />;
  return <ShipBlock source={source} nodeKey={nodeKey} />;
}
