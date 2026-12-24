#!/usr/bin/env node
// Validates a cited news brief and writes it as a dashboard report. The brief
// itself is written elsewhere, for example by a scheduled agent automation
// (see collectors/README.md, "AI news"). This script makes no request; it
// keeps only items with a dated https citation and copies selected fields.
//
//   node ai-news.mjs --input reports/ai-news-brief.json --out reports/ai-news.json
//
// Rows (kind: fields):
//   source: target                                          brief:<name>
//   item:   id, date, title, source, url, primary, affects, relevance   id: the brief's id or the URL
//   gap:    part, count                                     uncited_items when items were dropped
//
// A brief marked failed, or with no valid item, is not written, so the
// dashboard keeps showing the last successful brief with its own date.
import { readFileSync } from 'node:fs';
import { buildReport, integerOption, isoOrNull, isMain, main, row, safeUrl } from './lib/report.mjs';

const USAGE = `Usage: node ai-news.mjs --input BRIEF.json --out FILE [--max-items N]

  --input FILE     brief in nimbalyst-dashboards/news-brief@1 format (required)
  --out FILE       report path, written atomically; - for stdout (required)
  --max-items N    most items to keep, newest first (default 10)`;

const SPEC = { input: { required: true }, out: { required: true }, 'max-items': { default: '10' } };
const FORMAT = 'nimbalyst-dashboards/news-brief@1';
const FIELDS = ['id', 'date', 'title', 'source', 'url', 'primary', 'affects', 'relevance'];

export const ROW_FIELDS = { source: ['target'], item: FIELDS, gap: ['part', 'count'] };

function bounded(value, max) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text ? (text.length > max ? text.slice(0, max - 1) + '…' : text) : null;
}

async function collect(options) {
  const brief = JSON.parse(readFileSync(options.input, 'utf8'));
  if (brief?.format !== FORMAT) throw new Error(`input is not a ${FORMAT} file`);
  if (brief.failed) throw new Error('the brief is marked failed; keeping the last successful report');
  const sourceTime = isoOrNull(brief.writtenAt);
  if (!sourceTime) throw new Error('writtenAt must be an ISO 8601 time');
  if (typeof brief.name !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(brief.name)) throw new Error('name must be a short identifier');
  const max = integerOption(options['max-items'], 'max-items', { max: 100 });

  const items = Array.isArray(brief.items) ? brief.items : [];
  const valid = [];
  for (const item of items) {
    const url = safeUrl(item?.url);
    const date = typeof item?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.date) ? item.date : null;
    const title = bounded(item?.title, 200);
    if (!url || !date || !title) continue;
    // A stable identity, so a dashboard keeps the same story selected when the
    // brief is reordered or extended: the brief's own id, else the citation.
    const id = typeof item.id === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(item.id) ? item.id : url;
    valid.push(row('item', {
      id,
      date,
      title,
      source: bounded(item.source, 120),
      url,
      primary: item.primary === true,
      affects: bounded(item.affects, 120),
      relevance: bounded(item.relevance, 300),
    }, FIELDS));
  }
  if (!valid.length) throw new Error('the brief has no cited item');
  valid.sort((a, b) => b.date.localeCompare(a.date));
  const kept = valid.slice(0, max);
  const dropped = items.length - valid.length;
  const rows = [row('source', { target: `brief:${brief.name}` }, ['target']), ...kept];
  if (dropped > 0) rows.push(row('gap', { part: 'uncited_items', count: dropped }, ['part', 'count']));
  return buildReport({ sourceTime, complete: dropped === 0, rows });
}

if (isMain(import.meta.url)) main(SPEC, collect, USAGE);
