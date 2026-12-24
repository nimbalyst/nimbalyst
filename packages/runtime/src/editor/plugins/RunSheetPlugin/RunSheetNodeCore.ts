/**
 * The run sheet blocks: ```steps, ```findings and ```ship fences. Each node
 * stores its fence body verbatim and the block parses it at render
 * (`core/runSheet.ts`), so keys this version does not read survive a save and
 * a parsed object is never re-serialized.
 *
 * React-free: `./RunSheetNodes.tsx` registers the React decorator and
 * re-exports this module; headless graphs (collab worker, CLI) import this
 * one directly. See `nodeDecoratorSlot.ts`.
 */

import type { JSX } from 'react';
import {
  $applyNodeReplacement,
  DecoratorNode,
  type DOMConversionMap,
  type DOMExportOutput,
  type EditorConfig,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type Spread,
} from 'lexical';

import { createNodeDecoratorSlot } from '../../nodes/nodeDecoratorSlot';
import { exportFencedBlockDOM, importFencedBlockDOM } from '../fencedBlock/fencedBlockTransformer';

export const STEPS_FENCE_LANGUAGE = 'steps';
export const FINDINGS_FENCE_LANGUAGE = 'findings';
export const SHIP_FENCE_LANGUAGE = 'ship';

export type RunSheetBlockKind = 'steps' | 'findings' | 'ship';

/** What a new block holds. */
export const DEFAULT_RUN_SHEET_SOURCES: Record<RunSheetBlockKind, string> = {
  steps: [
    'stages: [built, reviewed, gated, committed]',
    'acceptedAt: gated',
    'items:',
    '  - id: 1',
    '    title: First step',
    '    owner: this',
    '    stage: built',
    '    steps:',
    '      - { title: A smaller piece of it, done: true }',
    '      - { title: Another piece }',
    '  - id: 2',
    '    title: Second step',
  ].join('\n'),
  findings: [
    'items:',
    '  - { id: R1, round: 1, step: 1, severity: blocker, state: open, text: What the reviewer found }',
  ].join('\n'),
  ship: [
    'repos:',
    '  - repo: my-repo',
    '    gate: { result: not run }',
    '    commit: none',
    '    deploy: n/a',
  ].join('\n'),
};

export interface RunSheetPayload {
  source?: string;
  key?: NodeKey;
}

export type SerializedRunSheetNode = Spread<{ source: string }, SerializedLexicalNode>;

/** One decorator for all three kinds; the block switches on `getKind()`. */
export const RunSheetNodeDecorator = createNodeDecoratorSlot<RunSheetBlockNode>();

/** Shared behavior. Not registered itself; each kind below is its own node type. */
export abstract class RunSheetBlockNode extends DecoratorNode<JSX.Element | null> {
  __source: string;

  constructor(source: string, key?: NodeKey) {
    super(key);
    this.__source = source;
  }

  abstract getKind(): RunSheetBlockKind;

  exportJSON(): SerializedRunSheetNode {
    return { type: this.getType(), version: 1, source: this.__source };
  }

  createDOM(_config: EditorConfig, _editor: LexicalEditor): HTMLElement {
    const div = document.createElement('div');
    div.className = `run-sheet-container run-sheet-container--${this.getKind()}`;
    return div;
  }

  updateDOM(): boolean {
    return false;
  }

  exportDOM(): DOMExportOutput {
    return exportFencedBlockDOM(this.getKind(), this.__source);
  }

  getSource(): string {
    return this.__source;
  }

  setSource(source: string): void {
    this.getWritable().__source = source;
  }

  /** The fence body, so diffs and search see the block's content. */
  getTextContent(): string {
    return this.__source;
  }

  isInline(): false {
    return false;
  }

  decorate(editor: LexicalEditor, config: EditorConfig): JSX.Element | null {
    return RunSheetNodeDecorator.decorate(this, editor, config);
  }
}

export class StepsNode extends RunSheetBlockNode {
  static getType(): string {
    return STEPS_FENCE_LANGUAGE;
  }

  static clone(node: StepsNode): StepsNode {
    return new StepsNode(node.__source, node.__key);
  }

  static importJSON(serialized: SerializedRunSheetNode): StepsNode {
    return $createStepsNode({ source: serialized.source });
  }

  static importDOM(): DOMConversionMap | null {
    return importFencedBlockDOM(STEPS_FENCE_LANGUAGE, (source) => $createStepsNode({ source }));
  }

  getKind(): RunSheetBlockKind {
    return 'steps';
  }
}

export class FindingsNode extends RunSheetBlockNode {
  static getType(): string {
    return FINDINGS_FENCE_LANGUAGE;
  }

  static clone(node: FindingsNode): FindingsNode {
    return new FindingsNode(node.__source, node.__key);
  }

  static importJSON(serialized: SerializedRunSheetNode): FindingsNode {
    return $createFindingsNode({ source: serialized.source });
  }

  static importDOM(): DOMConversionMap | null {
    return importFencedBlockDOM(FINDINGS_FENCE_LANGUAGE, (source) => $createFindingsNode({ source }));
  }

  getKind(): RunSheetBlockKind {
    return 'findings';
  }
}

export class ShipNode extends RunSheetBlockNode {
  static getType(): string {
    return SHIP_FENCE_LANGUAGE;
  }

  static clone(node: ShipNode): ShipNode {
    return new ShipNode(node.__source, node.__key);
  }

  static importJSON(serialized: SerializedRunSheetNode): ShipNode {
    return $createShipNode({ source: serialized.source });
  }

  static importDOM(): DOMConversionMap | null {
    return importFencedBlockDOM(SHIP_FENCE_LANGUAGE, (source) => $createShipNode({ source }));
  }

  getKind(): RunSheetBlockKind {
    return 'ship';
  }
}

export function $createStepsNode(payload?: RunSheetPayload): StepsNode {
  return $applyNodeReplacement(new StepsNode(payload?.source ?? DEFAULT_RUN_SHEET_SOURCES.steps, payload?.key));
}

export function $createFindingsNode(payload?: RunSheetPayload): FindingsNode {
  return $applyNodeReplacement(new FindingsNode(payload?.source ?? DEFAULT_RUN_SHEET_SOURCES.findings, payload?.key));
}

export function $createShipNode(payload?: RunSheetPayload): ShipNode {
  return $applyNodeReplacement(new ShipNode(payload?.source ?? DEFAULT_RUN_SHEET_SOURCES.ship, payload?.key));
}

export function $isRunSheetBlockNode(node: LexicalNode | null | undefined): node is RunSheetBlockNode {
  return node instanceof RunSheetBlockNode;
}

export function $isStepsNode(node: LexicalNode | null | undefined): node is StepsNode {
  return node instanceof StepsNode;
}

export function $isFindingsNode(node: LexicalNode | null | undefined): node is FindingsNode {
  return node instanceof FindingsNode;
}

export function $isShipNode(node: LexicalNode | null | undefined): node is ShipNode {
  return node instanceof ShipNode;
}

export const RUN_SHEET_NODES = [StepsNode, FindingsNode, ShipNode];
