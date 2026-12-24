import { fuzzyMatch } from '@nimbalyst/runtime/utils/fuzzyMatch';
import type { PaletteEntry, PaletteSource } from './types';

/** Below this a subsequence match is letters scattered through a long title. */
const MIN_FUZZY_SCORE = 0.4;
const MIN_FUZZY_QUERY = 3;

const normalize = (text: string) => text.toLowerCase().replace(/(\.\.\.|…)$/, '').trim();
const words = (text: string) => normalize(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

function everyTokenStartsAWord(tokens: readonly string[], candidates: readonly string[]): boolean {
  return tokens.length > 0 && tokens.every((token) => candidates.some((word) => word.startsWith(token)));
}

/** 0 is no match. Tiers are far enough apart that a later tie-break never crosses one. */
export function scorePaletteEntry(entry: PaletteEntry, query: string): number {
  const q = normalize(query);
  if (!q) return 0;
  const title = normalize(entry.title);
  const aliases = (entry.aliases ?? []).map(normalize);

  if (title === q) return 100;
  if (aliases.includes(q)) return 95;
  if (title.startsWith(q)) return 80;

  const tokens = words(q);
  const titleWords = words(title);
  if (everyTokenStartsAWord(tokens, titleWords)) return 70;
  const aliasWords = aliases.flatMap(words);
  if (everyTokenStartsAWord(tokens, [...titleWords, ...aliasWords])) return 60;
  if (everyTokenStartsAWord(tokens, [...titleWords, ...aliasWords, ...words(entry.subtitle ?? '')])) return 40;

  if (q.length < MIN_FUZZY_QUERY) return 0;
  const fuzzy = fuzzyMatch(q, title).score;
  return fuzzy >= MIN_FUZZY_SCORE ? fuzzy * 20 : 0;
}

/** Best match first. Recently used, then the order given, break ties. */
export function rankPaletteEntries(
  entries: readonly PaletteEntry[],
  query: string,
  recentIds: readonly string[] = [],
): Array<{ entry: PaletteEntry; score: number }> {
  const recency = (id: string) => {
    const index = recentIds.indexOf(id);
    return index === -1 ? recentIds.length : index;
  };
  return entries
    .map((entry) => ({ entry, score: scorePaletteEntry(entry, query) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || recency(a.entry.id) - recency(b.entry.id));
}

export interface PaletteGroup {
  key: string;
  label: string;
  entries: PaletteEntry[];
}

const SOURCES: ReadonlyArray<{ source: PaletteSource; label: string }> = [
  { source: 'settings', label: 'Settings' },
  { source: 'actions', label: 'Actions' },
];

/**
 * The list as shown. With nothing typed it is every entry once, recently used
 * first. With a search it is the matches, the group holding the best one first.
 */
export function groupPaletteEntries(
  entries: readonly PaletteEntry[],
  query: string,
  recentIds: readonly string[] = [],
): { groups: PaletteGroup[]; bestScore: number } {
  const nonEmpty = (groups: PaletteGroup[]) => groups.filter((group) => group.entries.length > 0);

  if (!query.trim()) {
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const recent = recentIds.flatMap((id) => byId.get(id) ?? []);
    const shown = new Set(recent.map((entry) => entry.id));
    const rest = (source: PaletteSource) =>
      entries.filter((entry) => entry.source === source && !shown.has(entry.id));
    return {
      groups: nonEmpty([
        { key: 'recent', label: 'Recent', entries: recent },
        { key: 'actions', label: 'Actions', entries: rest('actions') },
        { key: 'settings', label: 'Settings', entries: rest('settings') },
      ]),
      bestScore: 0,
    };
  }

  const ranked = rankPaletteEntries(entries, query, recentIds);
  const found = SOURCES.map(({ source, label }) => {
    const matches = ranked.filter(({ entry }) => entry.source === source);
    return {
      score: matches[0]?.score ?? 0,
      group: { key: source, label, entries: matches.map(({ entry }) => entry) },
    };
  }).sort((a, b) => b.score - a.score);
  return { groups: nonEmpty(found.map(({ group }) => group)), bestScore: ranked[0]?.score ?? 0 };
}
