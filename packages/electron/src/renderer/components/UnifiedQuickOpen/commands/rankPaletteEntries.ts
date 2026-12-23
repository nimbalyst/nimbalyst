import { fuzzyMatch } from '@nimbalyst/runtime/utils/fuzzyMatch';
import type { PaletteEntry } from './types';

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
