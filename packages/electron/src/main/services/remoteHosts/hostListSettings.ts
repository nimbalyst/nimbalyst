/**
 * The app's host list (`hostListFile.ts`) in its data folder. Opened on first
 * use, so a launch with no remote host never creates a file. What happens to
 * the list goes to the log and the app's own statistics: its migration before
 * and after, and once per launch what was found.
 */

import { app } from 'electron';
import { logger } from '../../utils/logger';
import { AnalyticsService } from '../analytics/AnalyticsService';
import type { HostListProblem } from '../../../shared/remoteHostSentences';
import type { HostListStore } from './hostList';
import { createHostListFile } from './hostListFile';

export function createSettingsHostList(problemChanged?: (problem: HostListProblem | null) => void): HostListStore {
  return createHostListFile({
    problemChanged,
    dir: app.getPath('userData'),
    report: (event, data) => {
      logger.main.info(`[RemoteHosts] remote-hosts:list-${event}`, data);
      if (event === 'migration-starting' || event === 'migration-ended') AnalyticsService.getInstance().sendEvent('remote_host_list_migration', { phase: event === 'migration-starting' ? 'starting' : 'ended', ...data });
      else if (event === 'opened') AnalyticsService.getInstance().sendEvent('remote_host_list_opened', data);
    },
  });
}
