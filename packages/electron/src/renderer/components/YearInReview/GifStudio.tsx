import React, { useEffect, useMemo, useState } from 'react';
import type {
  AgentProviderKey,
  ExportYearInReviewGifResult,
  YearInReviewReport,
} from '../../../shared/yearInReview';
import { getCellColor } from './ActivityGridCard';

interface GifStudioProps {
  report: YearInReviewReport;
  onExportMarkdown: () => Promise<void>;
}

type CardTheme = 'midnight' | 'terminal' | 'ember' | 'light';
type CardFormat = '16:9' | '1:1';
type GridStyle = 'agent' | 'github';

const THEME_PALETTE: Record<
  CardTheme,
  {
    bg1: string;
    bg2: string;
    glow: string;
    text: string;
    muted: string;
    cardBg: string;
    cardBorder: string;
    accent: string;
  }
> = {
  midnight: {
    bg1: '#101320',
    bg2: '#161822',
    glow: 'rgba(99, 149, 255, 0.30)',
    text: '#f4f6fc',
    muted: 'rgba(235, 240, 255, 0.65)',
    cardBg: 'rgba(255, 255, 255, 0.06)',
    cardBorder: 'rgba(255, 255, 255, 0.14)',
    accent: '#6395ff',
  },
  terminal: {
    bg1: '#09130f',
    bg2: '#0e1915',
    glow: 'rgba(79, 209, 165, 0.25)',
    text: '#e9fff5',
    muted: 'rgba(218, 255, 238, 0.65)',
    cardBg: 'rgba(255, 255, 255, 0.05)',
    cardBorder: 'rgba(79, 209, 165, 0.22)',
    accent: '#4fd1a5',
  },
  ember: {
    bg1: '#1b130e',
    bg2: '#171419',
    glow: 'rgba(232, 146, 99, 0.30)',
    text: '#fff6ef',
    muted: 'rgba(255, 232, 215, 0.65)',
    cardBg: 'rgba(255, 255, 255, 0.06)',
    cardBorder: 'rgba(232, 146, 99, 0.25)',
    accent: '#e89263',
  },
  light: {
    bg1: '#f7f9fc',
    bg2: '#eef2f9',
    glow: 'rgba(99, 149, 255, 0.20)',
    text: '#141724',
    muted: '#5b647a',
    cardBg: 'rgba(255, 255, 255, 0.84)',
    cardBorder: 'rgba(20, 23, 36, 0.12)',
    accent: '#4a78e8',
  },
};

const PROVIDER_COLORS: Record<AgentProviderKey, string> = {
  claude: '#e89263',
  codex: '#4fd1a5',
  gemini: '#7aa2ff',
  other: '#b08cff',
};

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function renderSlideToCanvas(
  canvas: HTMLCanvasElement,
  slideKey: string,
  slidePos: number,
  totalSlides: number,
  report: YearInReviewReport,
  opts: {
    theme: CardTheme;
    gridStyle: GridStyle;
    showBrand: boolean;
  }
) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const pal = THEME_PALETTE[opts.theme];
  const pad = Math.round(w * 0.055);

  // Background gradient
  const bg = ctx.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, pal.bg1);
  bg.addColorStop(1, pal.bg2);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  // Accent radial glow
  const glow = ctx.createRadialGradient(w * 0.85, h * 0.14, 10, w * 0.85, h * 0.14, w * 0.52);
  glow.addColorStop(0, pal.glow);
  glow.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, h);

  // Header row
  const headerY = pad + 18;
  if (opts.showBrand) {
    drawRoundedRect(ctx, pad, pad, 28, 28, 7);
    ctx.fillStyle = pal.accent;
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 16px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('N', pad + 14, pad + 20);

    ctx.textAlign = 'left';
    ctx.fillStyle = pal.text;
    ctx.font = '700 18px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.fillText(`Nimbalyst · ${report.rangeLabel}`, pad + 38, pad + 20);
  }

  ctx.textAlign = 'right';
  ctx.fillStyle = pal.muted;
  ctx.font = '600 16px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(`0${slidePos} / 0${totalSlides}`, w - pad, headerY);
  ctx.textAlign = 'left';

  // Middle slide content
  const contentTop = Math.round(h * 0.25);

  if (slideKey === 'headline') {
    ctx.fillStyle = pal.accent;
    ctx.font = '700 14px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText('MY YEAR IN AI AGENTS', pad, contentTop);

    ctx.fillStyle = pal.text;
    ctx.font = `700 ${w >= 800 ? 42 : 34}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.fillText(report.archetype.title, pad, contentTop + 48);

    const kpis = [
      { v: report.summary.totalSessions.toLocaleString(), l: 'Sessions' },
      { v: report.summary.totalToolCalls.toLocaleString(), l: 'Tool Calls' },
      { v: report.summary.totalPrompts.toLocaleString(), l: 'Prompts' },
      { v: `${report.summary.longestStreakDays}d`, l: 'Best Streak' },
    ];
    const cols = w >= 800 ? 4 : 2;
    const gap = 14;
    const boxW = (w - pad * 2 - gap * (cols - 1)) / cols;
    const boxH = 92;
    const startY = contentTop + 82;

    kpis.forEach((k, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const bx = pad + col * (boxW + gap);
      const by = startY + row * (boxH + gap);
      drawRoundedRect(ctx, bx, by, boxW, boxH, 12);
      ctx.fillStyle = pal.cardBg;
      ctx.fill();
      ctx.strokeStyle = pal.cardBorder;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.fillStyle = pal.text;
      ctx.font = '700 28px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.fillText(k.v, bx + 16, by + 44);
      ctx.fillStyle = pal.muted;
      ctx.font = '500 14px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.fillText(k.l, bx + 16, by + 70);
    });
  } else if (slideKey === 'providers') {
    ctx.fillStyle = pal.accent;
    ctx.font = '700 14px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText(`${report.providers.length} PROVIDERS · 1 WORKSPACE`, pad, contentTop);

    ctx.fillStyle = pal.text;
    ctx.font = `700 ${w >= 800 ? 38 : 30}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.fillText('Cross-Agent Breakdown', pad, contentTop + 46);

    const barY = contentTop + 84;
    const barW = w - pad * 2;
    const barH = 26;
    let curX = pad;
    report.providers.forEach((p) => {
      const segW = Math.max(8, (p.sharePct / 100) * barW);
      ctx.fillStyle = PROVIDER_COLORS[p.key];
      drawRoundedRect(ctx, curX, barY, Math.min(segW - 3, pad + barW - curX), barH, 6);
      ctx.fill();
      curX += segW;
    });

    const rowY = barY + 58;
    report.providers.slice(0, 4).forEach((p, idx) => {
      const y = rowY + idx * 34;
      ctx.fillStyle = PROVIDER_COLORS[p.key];
      drawRoundedRect(ctx, pad, y - 12, 14, 14, 3);
      ctx.fill();

      ctx.fillStyle = pal.text;
      ctx.font = '600 18px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.fillText(p.label, pad + 24, y);

      ctx.textAlign = 'right';
      ctx.fillStyle = pal.muted;
      ctx.font = '600 17px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillText(`${p.sharePct}% · ${p.sessions.toLocaleString()} sessions`, w - pad, y);
      ctx.textAlign = 'left';
    });
  } else if (slideKey === 'grid') {
    ctx.fillStyle = '#39d353';
    ctx.font = '700 14px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText(
      `${report.summary.activeDays} ACTIVE DAYS · ${report.summary.longestStreakDays}-DAY STREAK`,
      pad,
      contentTop
    );

    ctx.fillStyle = pal.text;
    ctx.font = `700 ${w >= 800 ? 34 : 28}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.fillText(
      opts.gridStyle === 'agent' ? 'My agent mix over the year.' : 'A year of shipping with agents.',
      pad,
      contentTop + 42
    );

    const frameX = pad;
    const frameY = contentTop + 68;
    const frameW = w - pad * 2;
    const weeks = report.activityGrid.weeks;
    const cellGap = 3;
    const cellSize = Math.max(
      4,
      Math.floor((frameW - 28 - (weeks.length - 1) * cellGap) / Math.max(1, weeks.length))
    );
    const frameH = 7 * cellSize + 6 * cellGap + 28;

    drawRoundedRect(ctx, frameX, frameY, frameW, frameH, 10);
    ctx.fillStyle = '#0d1117';
    ctx.fill();
    ctx.strokeStyle = '#30363d';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    const startX = frameX + Math.floor((frameW - (weeks.length * (cellSize + cellGap) - cellGap)) / 2);
    const startY = frameY + 14;

    weeks.forEach((week, wIdx) => {
      week.forEach((day, dIdx) => {
        if (day.isFuture) return;
        const cx = startX + wIdx * (cellSize + cellGap);
        const cy = startY + dIdx * (cellSize + cellGap);
        ctx.fillStyle = getCellColor(day, day.level, opts.gridStyle);
        drawRoundedRect(ctx, cx, cy, cellSize, cellSize, 2);
        ctx.fill();
      });
    });

    if (opts.gridStyle === 'agent') {
      const legY = frameY + frameH + 26;
      const items: Array<[string, string]> = [
        ['Claude', PROVIDER_COLORS.claude],
        ['Codex', PROVIDER_COLORS.codex],
        ['Gemini', PROVIDER_COLORS.gemini],
        ['Other', PROVIDER_COLORS.other],
      ];
      let lx = pad;
      items.forEach(([lbl, color]) => {
        ctx.fillStyle = color;
        drawRoundedRect(ctx, lx, legY - 10, 11, 11, 2);
        ctx.fill();
        ctx.fillStyle = pal.muted;
        ctx.font = '600 13px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText(lbl, lx + 16, legY);
        lx += 96;
      });
    }
  } else if (slideKey === 'calm') {
    ctx.fillStyle = '#4fd1a5';
    ctx.font = '700 14px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText('THE CALMER CURVE', pad, contentTop);

    const drop = report.profanity.halfYearChangePct;
    const headline =
      drop !== null && drop < 0
        ? `Agents got smarter. I swore ${Math.abs(Math.round(drop))}% less.`
        : `${report.profanity.totalPolite.toLocaleString()} polite prompts vs ${report.profanity.totalProfanity} spicy ones.`;

    ctx.fillStyle = pal.text;
    ctx.font = `700 ${w >= 800 ? 32 : 26}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.fillText(headline, pad, contentTop + 44);

    const months = report.profanity.monthly;
    const maxR = Math.max(4, ...months.map((m) => m.ratePer100));
    const chartTop = contentTop + 82;
    const chartH = Math.round(h * 0.28);
    const chartW = w - pad * 2;

    if (months.length > 1) {
      const lineGrad = ctx.createLinearGradient(pad, 0, pad + chartW, 0);
      lineGrad.addColorStop(0, '#f06a6a');
      lineGrad.addColorStop(0.55, '#f2c063');
      lineGrad.addColorStop(1, '#4fd1a5');
      ctx.strokeStyle = lineGrad;
      ctx.lineWidth = 4.5;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      months.forEach((m, i) => {
        const px = pad + (i / (months.length - 1)) * chartW;
        const py = chartTop + chartH - (m.ratePer100 / maxR) * chartH;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
    }
  } else {
    // Badges outro
    ctx.fillStyle = pal.accent;
    ctx.font = '700 14px ui-monospace, SFMono-Regular, Menlo, monospace';
    const unlocked = report.achievements.filter((a) => a.unlocked);
    ctx.fillText(`LEVEL ${report.archetype.level} · ${unlocked.length} BADGES UNLOCKED`, pad, contentTop);

    ctx.fillStyle = pal.text;
    ctx.font = `700 ${w >= 800 ? 36 : 28}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.fillText(
      `${report.summary.totalSessions.toLocaleString()} sessions. ${report.summary.workspaceCount} workspaces.`,
      pad,
      contentTop + 46
    );

    const pills = unlocked.length > 0 ? unlocked.slice(0, 4).map((a) => a.name) : [report.archetype.title];
    let px = pad;
    let py = contentTop + 86;
    ctx.font = '600 16px -apple-system, BlinkMacSystemFont, sans-serif';
    pills.forEach((name) => {
      const tw = ctx.measureText(name).width + 28;
      if (px + tw > w - pad) {
        px = pad;
        py += 46;
      }
      drawRoundedRect(ctx, px, py, tw, 36, 9);
      ctx.fillStyle = pal.cardBg;
      ctx.fill();
      ctx.strokeStyle = pal.cardBorder;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.fillStyle = pal.text;
      ctx.fillText(name, px + 14, py + 23);
      px += tw + 10;
    });
  }

  // Footer
  const footerY = h - pad;
  ctx.strokeStyle = pal.cardBorder;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(pad, footerY - 26);
  ctx.lineTo(w - pad, footerY - 26);
  ctx.stroke();

  ctx.fillStyle = pal.muted;
  ctx.font = '500 14px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(`Generated locally across ${report.summary.workspaceCount} workspaces`, pad, footerY);

  if (opts.showBrand) {
    ctx.textAlign = 'right';
    ctx.fillStyle = pal.accent;
    ctx.font = '700 15px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText('nimbalyst.com', w - pad, footerY);
    ctx.textAlign = 'left';
  }
}

export const GifStudio: React.FC<GifStudioProps> = ({ report, onExportMarkdown }) => {
  const [format, setFormat] = useState<CardFormat>('16:9');
  const [theme, setTheme] = useState<CardTheme>('midnight');
  const [gridStyle, setGridStyle] = useState<GridStyle>('agent');
  const [includeModels, setIncludeModels] = useState(true);
  const [includeGrid, setIncludeGrid] = useState(true);
  const [includeCalm, setIncludeCalm] = useState(true);
  const [showBrand, setShowBrand] = useState(true);
  const [playing, setPlaying] = useState(true);
  const [slideIdx, setSlideIdx] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [statusMsg, setStatusMsg] = useState('Ready · Encoded locally as a looping GIF');

  const activeSlides = useMemo(() => {
    const list: Array<{ key: string; label: string }> = [{ key: 'headline', label: '1. Headline' }];
    if (includeModels && report.providers.length > 0) list.push({ key: 'providers', label: '2. Cross-Agent' });
    if (includeGrid) list.push({ key: 'grid', label: '3. Activity Grid' });
    if (includeCalm) list.push({ key: 'calm', label: '4. Calmer Curve' });
    list.push({ key: 'badges', label: '5. Badges' });
    return list;
  }, [includeModels, includeGrid, includeCalm, report.providers.length]);

  const safeIdx = slideIdx % activeSlides.length;
  const activeSlide = activeSlides[safeIdx];

  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => {
      setSlideIdx((prev) => (prev + 1) % activeSlides.length);
    }, 2400);
    return () => window.clearInterval(timer);
  }, [playing, activeSlides.length]);

  const pal = THEME_PALETTE[theme];

  const handleExportGif = async () => {
    if (exporting) return;
    setExporting(true);
    setStatusMsg('Rendering frames and encoding GIF...');
    try {
      const width = format === '16:9' ? 960 : 720;
      const height = format === '16:9' ? 540 : 720;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D context unavailable');

      const framesRgbaBase64: string[] = [];
      const delaysCentisecs: number[] = [];

      activeSlides.forEach((s, idx) => {
        renderSlideToCanvas(canvas, s.key, idx + 1, activeSlides.length, report, {
          theme,
          gridStyle,
          showBrand,
        });
        const img = ctx.getImageData(0, 0, width, height);
        framesRgbaBase64.push(uint8ToBase64(new Uint8Array(img.data.buffer)));
        delaysCentisecs.push(240); // 2.4 seconds per slide
      });

      const res: ExportYearInReviewGifResult = await window.electronAPI.invoke(
        'year-in-review:export-gif',
        {
          width,
          height,
          framesRgbaBase64,
          delaysCentisecs,
          defaultFileName: `nimbalyst-year-in-review-${String(report.range).replace(/[^a-z0-9-]/gi, '')}.gif`,
        }
      );

      if (res.canceled) {
        setStatusMsg('Export canceled');
      } else {
        const kb = res.sizeBytes ? `${Math.round(res.sizeBytes / 1024)} KB` : '';
        setStatusMsg(`Saved GIF (${kb}) to ${res.filePath}`);
      }
    } catch (err) {
      setStatusMsg(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[1.35fr_340px] gap-4 items-start">
      {/* Live animated preview stage */}
      <section className="rounded-xl border border-nim bg-nim-secondary p-4">
        <div className="flex items-center justify-between gap-2 mb-3">
          <div>
            <h3 className="text-[15px] font-semibold text-nim">Animated Share GIF Preview</h3>
            <p className="text-xs text-nim-muted">
              Loops {activeSlides.length} slides (~{(activeSlides.length * 2.4).toFixed(1)}s) sized for X auto-play
            </p>
          </div>
          <span className="text-[11px] font-mono px-2.5 py-0.5 rounded-full border border-nim text-nim-muted">
            {format === '16:9' ? '960x540 · 16:9 GIF' : '720x720 · 1:1 GIF'}
          </span>
        </div>

        <div
          className="rounded-lg border border-nim p-5 flex items-center justify-center"
          style={{ background: '#0b0b0e' }}
        >
          <div
            className="w-full rounded-xl p-6 flex flex-col justify-between transition-all"
            style={{
              maxWidth: format === '16:9' ? 620 : 420,
              aspectRatio: format === '16:9' ? '16 / 9' : '1 / 1',
              background: `radial-gradient(380px 200px at 86% 12%, ${pal.glow}, transparent 65%), linear-gradient(145deg, ${pal.bg1}, ${pal.bg2})`,
              color: pal.text,
              border: `1px solid ${pal.cardBorder}`,
            }}
          >
            {/* Card header */}
            <div className="flex items-center justify-between text-xs">
              <div
                className="flex items-center gap-2 font-semibold"
                style={{ visibility: showBrand ? 'visible' : 'hidden' }}
              >
                <span
                  className="w-5 h-5 rounded flex items-center justify-center text-[11px] font-bold text-white"
                  style={{ background: pal.accent }}
                >
                  N
                </span>
                <span>Nimbalyst · {report.rangeLabel}</span>
              </div>
              <span className="font-mono text-[11px]" style={{ color: pal.muted }}>
                0{safeIdx + 1} / 0{activeSlides.length}
              </span>
            </div>

            {/* Slide body */}
            <div className="my-2">
              {activeSlide.key === 'headline' && (
                <div>
                  <div
                    className="font-mono text-[10px] uppercase tracking-widest font-semibold mb-1"
                    style={{ color: pal.accent }}
                  >
                    My Year in AI Agents
                  </div>
                  <div className="text-2xl font-bold tracking-tight mb-3">{report.archetype.title}</div>
                  <div className={`grid gap-2 ${format === '16:9' ? 'grid-cols-4' : 'grid-cols-2'}`}>
                    {[
                      [report.summary.totalSessions.toLocaleString(), 'Sessions'],
                      [report.summary.totalToolCalls.toLocaleString(), 'Tool Calls'],
                      [report.summary.totalPrompts.toLocaleString(), 'Prompts'],
                      [`${report.summary.longestStreakDays}d`, 'Best Streak'],
                    ].map(([val, lbl]) => (
                      <div
                        key={lbl}
                        className="rounded-lg p-2.5"
                        style={{ background: pal.cardBg, border: `1px solid ${pal.cardBorder}` }}
                      >
                        <div className="text-lg font-bold tabular-nums">{val}</div>
                        <div className="text-[10px]" style={{ color: pal.muted }}>
                          {lbl}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {activeSlide.key === 'providers' && (
                <div>
                  <div
                    className="font-mono text-[10px] uppercase tracking-widest font-semibold mb-1"
                    style={{ color: pal.accent }}
                  >
                    {report.providers.length} Providers · 1 Workspace
                  </div>
                  <div className="text-2xl font-bold tracking-tight mb-3">Cross-Agent Breakdown</div>
                  <div className="h-4 rounded-md overflow-hidden flex gap-0.5 mb-3">
                    {report.providers.map((p) => (
                      <div
                        key={p.key}
                        style={{
                          width: `${Math.max(4, p.sharePct)}%`,
                          background: PROVIDER_COLORS[p.key],
                        }}
                      />
                    ))}
                  </div>
                  <div className="flex flex-wrap justify-between gap-2 font-mono text-xs">
                    {report.providers.map((p) => (
                      <span key={p.key} style={{ color: PROVIDER_COLORS[p.key] }}>
                        {p.label} {p.sharePct}%
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {activeSlide.key === 'grid' && (
                <div>
                  <div
                    className="font-mono text-[10px] uppercase tracking-widest font-semibold mb-1"
                    style={{ color: '#39d353' }}
                  >
                    {report.summary.activeDays} Active Days · {report.summary.longestStreakDays}-Day Streak
                  </div>
                  <div className="text-xl font-bold tracking-tight mb-2">
                    {gridStyle === 'agent' ? 'My agent mix over the year.' : 'A year of shipping with agents.'}
                  </div>
                  <div
                    className="rounded-lg p-2 grid gap-[2px]"
                    style={{
                      background: 'rgba(13,17,23,0.82)',
                      border: '1px solid rgba(255,255,255,0.12)',
                      gridTemplateColumns: `repeat(${report.activityGrid.weeks.length}, 1fr)`,
                    }}
                  >
                    {report.activityGrid.weeks.map((week, wi) => (
                      <div key={wi} className="grid gap-[2px]" style={{ gridTemplateRows: 'repeat(7, 6px)' }}>
                        {week.map((day) => (
                          <div
                            key={day.date}
                            style={{
                              borderRadius: 1.5,
                              background: day.isFuture
                                ? 'transparent'
                                : getCellColor(day, day.level, gridStyle),
                            }}
                          />
                        ))}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {activeSlide.key === 'calm' && (
                <div>
                  <div
                    className="font-mono text-[10px] uppercase tracking-widest font-semibold mb-1"
                    style={{ color: '#4fd1a5' }}
                  >
                    The Calmer Curve
                  </div>
                  <div className="text-xl font-bold tracking-tight mb-2">
                    {report.profanity.halfYearChangePct !== null && report.profanity.halfYearChangePct < 0
                      ? `Agents got smarter. I swore ${Math.abs(Math.round(report.profanity.halfYearChangePct))}% less.`
                      : `${report.profanity.totalPolite.toLocaleString()} polite prompts vs ${report.profanity.totalProfanity} spicy ones.`}
                  </div>
                  <svg viewBox="0 0 520 82" className="w-full h-auto block">
                    <defs>
                      <linearGradient id="studioSpark" x1="0" y1="0" x2="1" y2="0">
                        <stop offset="0%" stopColor="#f06a6a" />
                        <stop offset="55%" stopColor="#f2c063" />
                        <stop offset="100%" stopColor="#4fd1a5" />
                      </linearGradient>
                    </defs>
                    {report.profanity.monthly.length > 1 && (
                      <path
                        d={report.profanity.monthly
                          .map((m, i) => {
                            const maxR = Math.max(4, ...report.profanity.monthly.map((x) => x.ratePer100));
                            const x = 10 + (i / (report.profanity.monthly.length - 1)) * 500;
                            const y = 72 - (m.ratePer100 / maxR) * 60;
                            return `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`;
                          })
                          .join(' ')}
                        fill="none"
                        stroke="url(#studioSpark)"
                        strokeWidth="4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    )}
                  </svg>
                </div>
              )}

              {activeSlide.key === 'badges' && (
                <div>
                  <div
                    className="font-mono text-[10px] uppercase tracking-widest font-semibold mb-1"
                    style={{ color: pal.accent }}
                  >
                    Level {report.archetype.level} ·{' '}
                    {report.achievements.filter((a) => a.unlocked).length} Badges Unlocked
                  </div>
                  <div className="text-xl font-bold tracking-tight mb-3">
                    {report.summary.totalSessions.toLocaleString()} sessions across{' '}
                    {report.summary.workspaceCount} workspaces.
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {(report.achievements.filter((a) => a.unlocked).length > 0
                      ? report.achievements.filter((a) => a.unlocked).slice(0, 4).map((a) => a.name)
                      : [report.archetype.title]
                    ).map((name) => (
                      <span
                        key={name}
                        className="px-2.5 py-1 rounded-md text-xs font-semibold"
                        style={{ background: pal.cardBg, border: `1px solid ${pal.cardBorder}` }}
                      >
                        {name}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Card footer */}
            <div
              className="flex items-center justify-between text-[11px] pt-2.5"
              style={{ borderTop: `1px solid ${pal.cardBorder}` }}
            >
              <span style={{ color: pal.muted }}>
                Generated locally across {report.summary.workspaceCount} workspaces
              </span>
              {showBrand && (
                <span className="font-mono font-semibold" style={{ color: pal.accent }}>
                  nimbalyst.com
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Playback & frame selector */}
        <div className="flex flex-wrap items-center justify-between gap-2 mt-3">
          <button
            type="button"
            onClick={() => setPlaying((p) => !p)}
            className="px-3 py-1.5 rounded-md border border-nim bg-nim text-xs text-nim hover:bg-nim-hover"
          >
            {playing ? 'Pause Loop' : 'Play Loop'}
          </button>

          <div className="flex flex-wrap gap-1.5">
            {activeSlides.map((s, idx) => (
              <button
                key={s.key}
                type="button"
                onClick={() => setSlideIdx(idx)}
                className={`px-2.5 py-1 rounded-md border text-[11px] ${
                  idx === safeIdx
                    ? 'border-[var(--nim-primary)] text-nim font-medium bg-nim'
                    : 'border-nim text-nim-muted hover:text-nim'
                }`}
              >
                {s.label}
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Studio Controls */}
      <aside className="rounded-xl border border-nim bg-nim-secondary p-4 space-y-4">
        <div>
          <div className="font-mono text-[10px] uppercase tracking-wider text-nim-muted mb-2">
            Format
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {(['16:9', '1:1'] as const).map((fmt) => (
              <button
                key={fmt}
                type="button"
                onClick={() => setFormat(fmt)}
                className={`py-1.5 rounded-md border text-xs ${
                  format === fmt
                    ? 'border-[var(--nim-primary)] bg-nim text-nim font-medium'
                    : 'border-nim text-nim-muted hover:text-nim'
                }`}
              >
                {fmt === '16:9' ? 'X GIF (16:9)' : 'Square (1:1)'}
              </button>
            ))}
          </div>
        </div>

        <div>
          <div className="font-mono text-[10px] uppercase tracking-wider text-nim-muted mb-2">
            Card Theme
          </div>
          <div className="grid grid-cols-4 gap-1.5">
            {(['midnight', 'terminal', 'ember', 'light'] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTheme(t)}
                className={`py-1.5 rounded-md border text-[11px] capitalize ${
                  theme === t
                    ? 'border-[var(--nim-primary)] bg-nim text-nim font-medium'
                    : 'border-nim text-nim-muted hover:text-nim'
                }`}
              >
                {t}
              </button>
            ))}
          </div>
        </div>

        <div>
          <div className="font-mono text-[10px] uppercase tracking-wider text-nim-muted mb-2">
            Activity Grid Coloring
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {([
              ['agent', 'By Agent'],
              ['github', 'GitHub Green'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setGridStyle(key)}
                className={`py-1.5 rounded-md border text-xs ${
                  gridStyle === key
                    ? 'border-[var(--nim-primary)] bg-nim text-nim font-medium'
                    : 'border-nim text-nim-muted hover:text-nim'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-2.5">
          <div className="font-mono text-[10px] uppercase tracking-wider text-nim-muted">
            Slides &amp; Privacy
          </div>
          {[
            ['Include Activity Grid', includeGrid, setIncludeGrid],
            ['Include Cross-Agent Split', includeModels, setIncludeModels],
            ['Include Calmer Curve', includeCalm, setIncludeCalm],
            ['Nimbalyst Branding', showBrand, setShowBrand],
          ].map(([label, checked, setter]) => (
            <label
              key={label as string}
              className="flex items-center justify-between text-xs text-nim cursor-pointer"
            >
              <span>{label as string}</span>
              <input
                type="checkbox"
                checked={checked as boolean}
                onChange={(e) => (setter as (v: boolean) => void)(e.target.checked)}
                className="accent-[var(--nim-primary)]"
              />
            </label>
          ))}
        </div>

        <div className="pt-3 border-t border-nim space-y-2">
          <button
            type="button"
            disabled={exporting}
            onClick={handleExportGif}
            className="w-full py-2 px-3 rounded-md text-xs font-semibold text-white disabled:opacity-50"
            style={{ background: '#4a78e8' }}
          >
            {exporting ? 'Encoding GIF...' : 'Export Animated GIF'}
          </button>
          <button
            type="button"
            onClick={onExportMarkdown}
            className="w-full py-2 px-3 rounded-md border border-nim bg-nim text-xs text-nim hover:bg-nim-hover"
          >
            Save Full Private Report (.md)
          </button>
          <div className="text-[11px] text-nim-muted text-center break-words">{statusMsg}</div>
        </div>
      </aside>
    </div>
  );
};
