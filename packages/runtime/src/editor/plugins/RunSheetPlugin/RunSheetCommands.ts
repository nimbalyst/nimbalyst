import { createCommand, type LexicalCommand } from 'lexical';

import type { RunSheetBlockKind } from './RunSheetNodeCore';

/** Inserts a run sheet block of the given kind with its starter body. */
export const INSERT_RUN_SHEET_BLOCK_COMMAND: LexicalCommand<RunSheetBlockKind> =
  createCommand('INSERT_RUN_SHEET_BLOCK_COMMAND');
