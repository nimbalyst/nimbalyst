import electron from 'electron';
import { join } from 'path';
import { getPreloadPath } from '../utils/appPaths';
import { FeatureUsageService, FEATURES } from '../services/FeatureUsageService';

const { app, BrowserWindow } = electron;

let yearInReviewWindow: electron.BrowserWindow | null = null;

export function createYearInReviewWindow(): electron.BrowserWindow {
  if (yearInReviewWindow && !yearInReviewWindow.isDestroyed()) {
    yearInReviewWindow.focus();
    return yearInReviewWindow;
  }

  // Recorded here so both the Window menu and the empty-session tip count;
  // the tip is hidden from anyone who has opened the report before.
  FeatureUsageService.getInstance().recordUsage(FEATURES.YEAR_IN_REVIEW_OPENED);

  yearInReviewWindow = new BrowserWindow({
    width: 1240,
    height: 860,
    show: false,
    autoHideMenuBar: true,
    title: 'Year in Review',
    webPreferences: {
      preload: getPreloadPath(),
      sandbox: false,
      contextIsolation: true,
    },
  });

  yearInReviewWindow.on('ready-to-show', () => {
    yearInReviewWindow?.show();
  });

  yearInReviewWindow.on('closed', () => {
    yearInReviewWindow = null;
  });

  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    yearInReviewWindow.loadURL(`${process.env['ELECTRON_RENDERER_URL']}?mode=year-in-review`);
  } else {
    const appPath = app.getAppPath();
    let htmlPath: string;
    if (app.isPackaged) {
      htmlPath = join(appPath, 'out/renderer/index.html');
    } else if (appPath.includes('/out/main') || appPath.includes('\\out\\main')) {
      htmlPath = join(appPath, '../renderer/index.html');
    } else {
      htmlPath = join(appPath, 'out/renderer/index.html');
    }
    yearInReviewWindow.loadFile(htmlPath, {
      query: { mode: 'year-in-review' },
    });
  }

  return yearInReviewWindow;
}

export function getYearInReviewWindow(): electron.BrowserWindow | null {
  return yearInReviewWindow;
}

export function closeYearInReviewWindow(): void {
  if (yearInReviewWindow && !yearInReviewWindow.isDestroyed()) {
    yearInReviewWindow.close();
  }
}
