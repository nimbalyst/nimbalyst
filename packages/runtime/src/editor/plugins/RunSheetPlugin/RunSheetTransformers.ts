/**
 * Markdown import/export for the run sheet blocks: ```steps, ```findings and
 * ```ship fences whose bodies the nodes keep verbatim.
 */

import type { MultilineElementTransformer } from '@lexical/markdown';

import { createFencedBlockTransformer } from '../fencedBlock/fencedBlockTransformer';
import {
  $createFindingsNode,
  $createShipNode,
  $createStepsNode,
  $isFindingsNode,
  $isShipNode,
  $isStepsNode,
  FINDINGS_FENCE_LANGUAGE,
  FindingsNode,
  SHIP_FENCE_LANGUAGE,
  ShipNode,
  STEPS_FENCE_LANGUAGE,
  StepsNode,
} from './RunSheetNodeCore';

export const STEPS_TRANSFORMER: MultilineElementTransformer = createFencedBlockTransformer({
  language: STEPS_FENCE_LANGUAGE,
  node: StepsNode,
  isNode: $isStepsNode,
  getSource: (node) => node.getSource(),
  create: (source) => $createStepsNode({ source }),
});

export const FINDINGS_TRANSFORMER: MultilineElementTransformer = createFencedBlockTransformer({
  language: FINDINGS_FENCE_LANGUAGE,
  node: FindingsNode,
  isNode: $isFindingsNode,
  getSource: (node) => node.getSource(),
  create: (source) => $createFindingsNode({ source }),
});

export const SHIP_TRANSFORMER: MultilineElementTransformer = createFencedBlockTransformer({
  language: SHIP_FENCE_LANGUAGE,
  node: ShipNode,
  isNode: $isShipNode,
  getSource: (node) => node.getSource(),
  create: (source) => $createShipNode({ source }),
});

export const RUN_SHEET_TRANSFORMERS = [STEPS_TRANSFORMER, FINDINGS_TRANSFORMER, SHIP_TRANSFORMER];
