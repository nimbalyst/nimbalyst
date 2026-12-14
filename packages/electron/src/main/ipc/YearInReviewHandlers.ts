import { BrowserWindow, dialog } from 'electron';
import * as fs from 'fs/promises';
import { safeHandle } from '../utils/ipcRegistry';
import { database } from '../database/PGLiteDatabaseWorker';
import { YearInReviewService } from '../services/YearInReviewService';
import { createYearInReviewWindow } from '../window/YearInReviewWindow';
import { encodeAnimationGif, bgraToRgbaInPlace } from '../services/gifEncoding';
import type {
  ExportYearInReviewGifRequest,
  ExportYearInReviewGifResult,
  YearInReviewRequest,
} from '../../shared/yearInReview';

let yearInReviewService: YearInReviewService | null = null;
const inFlightReports = new Map<string, Promise<any>>();
const cachedReports = new Map<string, { at: number; data: any }>();
const REPORT_CACHE_TTL_MS = 60_000;

export function registerYearInReviewHandlers(): void {
  yearInReviewService = new YearInReviewService(database);

  // Lets the renderer (the Year in Review tip) open the same window as the
  // Window > Year in Review menu item.
  safeHandle('year-in-review:open-window', async () => {
    createYearInReviewWindow();
  });

  safeHandle(
    'year-in-review:get-report',
    async (_event, request?: YearInReviewRequest & { forceRefresh?: boolean }) => {
      const req = request || {};
      const cacheKey = `${req.range ?? 'rolling-12m'}::${req.timezoneOffsetMinutes ?? 'local'}`;

      if (!req.forceRefresh) {
        const cached = cachedReports.get(cacheKey);
        if (cached && Date.now() - cached.at < REPORT_CACHE_TTL_MS) {
          return cached.data;
        }
        const pending = inFlightReports.get(cacheKey);
        if (pending) return pending;
      }

      const promise = yearInReviewService!
        .getReport(req)
        .then((data) => {
          cachedReports.set(cacheKey, { at: Date.now(), data });
          return data;
        })
        .finally(() => {
          inFlightReports.delete(cacheKey);
        });

      inFlightReports.set(cacheKey, promise);
      return promise;
    }
  );

  safeHandle(
    'year-in-review:export-gif',
    async (event, request: ExportYearInReviewGifRequest): Promise<ExportYearInReviewGifResult> => {
      if (!request || !Array.isArray(request.framesRgbaBase64) || request.framesRgbaBase64.length === 0) {
        throw new Error('No frames provided for GIF export.');
      }

      const ownerWindow = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      const saveResult = await dialog.showSaveDialog(ownerWindow as BrowserWindow, {
        title: 'Export Year in Review GIF',
        defaultPath: request.defaultFileName || 'nimbalyst-year-in-review.gif',
        filters: [{ name: 'Animated GIF', extensions: ['gif'] }],
      });

      if (saveResult.canceled || !saveResult.filePath) {
        return { canceled: true };
      }

      const frames = request.framesRgbaBase64.map((b64) => {
        const rgba = Buffer.from(b64, 'base64');
        // encodeAnimationGif swaps BGRA -> RGBA in place; pre-swapping RGBA -> BGRA preserves true colors.
        bgraToRgbaInPlace(rgba);
        return {
          width: request.width,
          height: request.height,
          data: rgba,
        };
      });

      const encoded = await encodeAnimationGif({
        frames,
        delays: request.delaysCentisecs,
      });

      await fs.writeFile(saveResult.filePath, encoded.buffer);
      return {
        canceled: false,
        filePath: saveResult.filePath,
        sizeBytes: encoded.buffer.length,
      };
    }
  );

  safeHandle(
    'year-in-review:export-markdown',
    async (
      event,
      request: { content: string; defaultFileName?: string }
    ): Promise<{ canceled: boolean; filePath?: string }> => {
      const ownerWindow = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      const saveResult = await dialog.showSaveDialog(ownerWindow as BrowserWindow, {
        title: 'Save Year in Review Report',
        defaultPath: request.defaultFileName || 'nimbalyst-year-in-review.md',
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      });

      if (saveResult.canceled || !saveResult.filePath) {
        return { canceled: true };
      }

      await fs.writeFile(saveResult.filePath, request.content, 'utf8');
      return { canceled: false, filePath: saveResult.filePath };
    }
  );
}
