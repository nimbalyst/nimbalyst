/**
 * Tip: Spreadsheet Mode Discovery
 *
 * Encourages active AI users to leave CSVs in spreadsheet mode rather than
 * flipping to source view -- sorting, formulas, and AI tools all work there.
 */

import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const TableIcon = <MaterialSymbol icon="table_chart" size={16} />;

export const spreadsheetDiscoverTip: TipDefinition = {
  id: 'tip-spreadsheet-discover',
  name: 'Spreadsheet Mode Discovery',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) =>
      context.hasReachedCount(FEATURE_USAGE_KEYS.SESSION_COMPLETED_WITH_TOOLS, 5),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: TableIcon,
    title: 'CSV files open as spreadsheets',
    body: 'A **.csv** file opens as a spreadsheet with sorting and formulas, and the agent can read and edit the cells directly.',
  },
};
