/**
 * Parses and serializes the body of a ```decision fence.
 *
 * The fence body is YAML, chosen so the block reads correctly on GitHub with no
 * Nimbalyst and so an agent can take the outcome off the raw file with no tool
 * call. YAML parsing lives here rather than in `@nimbalyst/collab-protocol`
 * because that package carries no runtime dependencies at all; it owns the
 * model and the pure logic, this owns the text.
 *
 * **Unknown keys survive.** Once a `decision` fence exists in a user's file the
 * syntax is effectively frozen: a v1 parser that dropped a key a later version
 * wrote would silently destroy it on the next save, in a file whose whole
 * purpose is being a durable record. So the parsed mapping is kept whole on
 * `DecisionBlockSource.raw`, and serialization writes the known keys back over
 * it in a stable order and then appends whatever it did not recognize. The
 * round-trip test that matters is the idempotence one -- export, import, export
 * again, and compare -- not merely that a known fence survives.
 */

import yaml from "js-yaml";
import {
  DECISION_ID_PREFIX,
  buildDecisionSealedRecord,
  checkDecisionSeal,
  isDecisionAskType,
  decisionDefaultVisibility,
  type DecisionBlockSource,
  type DecisionEntrySource,
  type DecisionSealBlockedReason,
  type DecisionSealedRecord,
  type DecisionSealedVote,
  type DecisionResolvedValue,
  type DecisionVote,
} from "@nimbalyst/collab-protocol";

/**
 * Key order for serialization. The question comes first because that is what a
 * reader scanning a diff needs; the sealed record comes last because it is
 * appended by the app and grows.
 */
const KNOWN_KEY_ORDER = [
  "id",
  "ask",
  "description",
  "type",
  "options",
  "items",
  "allowOther",
  "minSelected",
  "maxSelected",
  "minItems",
  "seed",
  "format",
  "placeholder",
  "minLength",
  "maxLength",
  "min",
  "max",
  "step",
  "minLabel",
  "maxLabel",
  "asked",
  "visibility",
  "resolved",
  "resolvedAt",
  "resolvedBy",
  "resolvedFrom",
  "removed",
  "score",
  "distribution",
  "votes",
] as const;

const KNOWN_KEYS = new Set<string>(KNOWN_KEY_ORDER);

/** `options:` and `items:` are interchangeable, so hand-authoring is forgiving. */
const ENTRY_KEYS = ["options", "items"] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asIsoString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return value instanceof Date && !Number.isNaN(value.getTime())
    ? value.toISOString()
    : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/**
 * Accepts both `asked: greg, karl` and a YAML list. The inline comma form is
 * what a person writing the fence by hand reaches for first, and rejecting it
 * would make the syntax feel like a config file rather than a sentence.
 */
function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((entry) => String(entry).trim())
      .filter((entry) => entry.length > 0);
  }
  const text = asString(value);
  if (!text) return [];
  return text
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseEntries(raw: Record<string, unknown>): DecisionEntrySource[] {
  for (const key of ENTRY_KEYS) {
    const value = raw[key];
    if (!Array.isArray(value)) continue;
    const entries: DecisionEntrySource[] = [];
    value.forEach((candidate, index) => {
      // A bare string entry (`- gutter`) is its own id and label. Cheap to
      // support and it is what a short poll looks like when typed by hand.
      if (typeof candidate === "string") {
        entries.push({ id: candidate, label: candidate });
        return;
      }
      const record = asRecord(candidate);
      if (!record) return;
      const id = asString(record.id) ?? `entry-${index + 1}`;
      const entry: DecisionEntrySource = { id, raw: { ...record } };
      const label = asString(record.label);
      const title = asString(record.title);
      const description = asString(record.description);
      const subtitle = asString(record.subtitle);
      const badge = asString(record.badge);
      const artifact = asString(record.artifact);
      const removable = asBoolean(record.removable);
      const defaultChecked = asBoolean(record.defaultChecked);
      if (label !== undefined) entry.label = label;
      if (title !== undefined) entry.title = title;
      if (description !== undefined) entry.description = description;
      if (subtitle !== undefined) entry.subtitle = subtitle;
      if (badge !== undefined) entry.badge = badge;
      if (artifact !== undefined) entry.artifact = artifact;
      if (removable !== undefined) entry.removable = removable;
      if (defaultChecked !== undefined) entry.defaultChecked = defaultChecked;
      entries.push(entry);
    });
    return entries;
  }
  return [];
}

function parseResolved(value: unknown): DecisionResolvedValue | undefined {
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((entry) => String(entry));
  return undefined;
}

/**
 * The sealed record's `votes:` is a list of single-key mappings (`- greg:
 * gutter`) rather than a mapping, so two people cannot collide on a key and so
 * the order the app wrote them in is preserved.
 */
function parseSealedVotes(value: unknown): DecisionSealedVote[] {
  if (!Array.isArray(value)) return [];
  const votes: DecisionSealedVote[] = [];
  for (const candidate of value) {
    const record = asRecord(candidate);
    if (record) {
      const explicit = asString(record.voter);
      if (explicit !== undefined) {
        votes.push({ voter: explicit, value: String(record.value ?? "") });
        continue;
      }
      const [voter, voteValue] = Object.entries(record)[0] ?? [];
      if (voter !== undefined) {
        votes.push({ voter, value: String(voteValue ?? "") });
      }
      continue;
    }
    const text = asString(candidate);
    if (text !== undefined) votes.push({ voter: text, value: "" });
  }
  return votes;
}

function parseSealed(
  raw: Record<string, unknown>
): DecisionSealedRecord | undefined {
  const resolved = parseResolved(raw.resolved);
  if (resolved === undefined) return undefined;

  const sealed: DecisionSealedRecord = {
    resolved,
    resolvedAt: asIsoString(raw.resolvedAt) ?? "",
    resolvedBy: asString(raw.resolvedBy) ?? "",
    votes: parseSealedVotes(raw.votes),
  };

  const resolvedFrom = asString(raw.resolvedFrom);
  if (resolvedFrom !== undefined) sealed.resolvedFrom = resolvedFrom;

  if (Array.isArray(raw.removed)) {
    sealed.removed = raw.removed.map((entry) => String(entry));
  }

  const score = asNumber(raw.score);
  if (score !== undefined) sealed.score = score;

  const distribution = asRecord(raw.distribution);
  if (distribution) {
    const parsed: Record<string, number> = {};
    for (const [key, value] of Object.entries(distribution)) {
      const count = asNumber(value);
      if (count !== undefined) parsed[key] = count;
    }
    sealed.distribution = parsed;
  }

  return sealed;
}

/** Generates a short, stable-looking block id, e.g. `dcn-7f3a2c`. */
export function createDecisionId(): string {
  const bytes = new Uint8Array(3);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  const suffix = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  return `${DECISION_ID_PREFIX}-${suffix}`;
}

/** FNV-1a, 32 bit, as hex. Compared only with itself, so it need not be cryptographic. */
function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * The id of a fence written without one, derived from its question
 * (`decisionQuestionFingerprint`), so every open of the file shows the same id
 * and the first write of the block (a seal, a vote, an authoring edit) writes
 * that same id. Two blocks asking the same question derive the same id; a
 * caller that can see both must tell them apart itself.
 */
export function deriveDecisionId(source: DecisionBlockSource): string {
  return `${DECISION_ID_PREFIX}-${fnv1a(decisionQuestionFingerprint(source)).slice(0, 6)}`;
}

/**
 * The `id` written in the fence, as a string (`id: 123` is "123"), or null
 * when the fence has none. Never a derived id.
 */
export function decisionExplicitId(source: DecisionBlockSource): string | null {
  const id = source.raw.id;
  return typeof id === "string" && id.trim() !== "" ? id : null;
}

/**
 * The `id` scalar exactly as written. YAML's default schema reads `id: 123`
 * as a number and `id: 1.10` as 1.1, so the text comes from a second,
 * string-only read.
 */
function writtenId(body: string, loaded: unknown): string | undefined {
  if (typeof loaded === "string") return loaded.trim() === "" ? undefined : loaded;
  if (loaded === undefined || loaded === null || (typeof loaded === "object" && !(loaded instanceof Date))) return undefined;
  try {
    const plain = asRecord(yaml.load(body, { schema: yaml.FAILSAFE_SCHEMA }));
    const id = plain ? asString(plain.id)?.trim() : undefined;
    if (id) return id;
  } catch {
    // Fall through to the parsed value.
  }
  return String(loaded);
}

/** An id as a YAML scalar: plain when that reads back the same, else double-quoted. */
function idScalar(id: string): string {
  return /^[A-Za-z0-9][\w.-]*$/.test(id) && !/^(true|false|null|yes|no|on|off|~|[-+]?[\d.]+(e[-+]?\d+)?)$/i.test(id) ? id : JSON.stringify(id);
}

/**
 * Where the root mapping's content starts: the first character that is not
 * whitespace, a comment, a directive line, a document marker, or a tag or
 * anchor on the root. `inline` is true when something other than indentation
 * precedes it on its line (`--- ask: A?`, `!!map {...}`).
 */
function rootContentStart(text: string): { at: number; inline: boolean } | null {
  let at = 0;
  let lineStart = 0;
  let inline = false;
  while (at < text.length) {
    const char = text[at];
    if (char === "\n") {
      at += 1;
      lineStart = at;
      inline = false;
      continue;
    }
    if (char === " " || char === "\t" || char === "\r") {
      at += 1;
      continue;
    }
    const atLineStart = at === lineStart;
    const lineEnd = text.indexOf("\n", at) < 0 ? text.length : text.indexOf("\n", at);
    if (char === "#" || (atLineStart && char === "%")) {
      at = lineEnd;
      continue;
    }
    if (atLineStart && text.startsWith("---", at) && /^---(\s|$)/.test(text.slice(at, at + 4))) {
      at += 3;
      inline = true;
      continue;
    }
    if (char === "!" || char === "&") {
      while (at < lineEnd && !/\s/.test(text[at])) at += 1;
      inline = true;
      continue;
    }
    return { at, inline };
  }
  return null;
}

/** Index just past the bracket closing the `[` or `{` at `open`, quotes respected; -1 when unclosed. */
function pastClosingBracket(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"' || char === "'") {
      const close = char === '"' ? /"(?:[^"\\]|\\.)*"/y : /'(?:[^']|'')*'/y;
      close.lastIndex = index;
      const match = close.exec(text);
      if (!match) return -1;
      index += match[0].length - 1;
    } else if (char === "[" || char === "{") {
      depth += 1;
    } else if (char === "]" || char === "}") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

/** Texts with a list or mapping under the `id` key replaced by `value`. */
function nonScalarIdReplacements(text: string, value: string): string[] {
  const out: string[] = [];
  // `id: [a, b]` or `{ ..., id: {x: 1} }`: the bracketed value.
  const inline = /(^[ \t]*|[{,][ \t]*)id[ \t]*:[ \t]*(?=[[{])/gm;
  for (let match = inline.exec(text); match; match = inline.exec(text)) {
    const open = match.index + match[0].length;
    const end = pastClosingBracket(text, open);
    if (end > 0) out.push(`${text.slice(0, open)}${value}${text.slice(end)}`);
  }
  // `id:` with a block list or mapping on the lines under it.
  const block = /^([ \t]*)id[ \t]*:([ \t]+#[^\n]*)?(\r?)\n/gm;
  for (let match = block.exec(text); match; match = block.exec(text)) {
    const indent = match[1].length;
    let end = match.index + match[0].length;
    while (end < text.length) {
      const lineEnd = text.indexOf("\n", end) < 0 ? text.length : text.indexOf("\n", end) + 1;
      const line = text.slice(end, lineEnd).replace(/\r?\n$/, "");
      const lead = /^[ \t]*/.exec(line)?.[0].length ?? 0;
      if (line.trim() === "" || !(lead > indent || (lead === indent && /^[ \t]*-(\s|$)/.test(line)))) break;
      end = lineEnd;
    }
    if (end === match.index + match[0].length) continue;
    out.push(`${text.slice(0, match.index)}${match[1]}id: ${value}${match[2] ?? ""}${match[3]}\n${text.slice(end)}`);
  }
  return out;
}

/** Candidate texts with the id written into a fence that has no usable `id`, most specific first. */
function idInsertions(body: string, id: string): string[] {
  const bom = body.startsWith("﻿") ? "﻿" : "";
  const text = body.slice(bom.length);
  const value = idScalar(id);
  const out: string[] = [];

  // A null or empty `id` key: write the value in its place.
  out.push(
    text.replace(/^([ \t]*id[ \t]*:)[ \t]*(?:~|null|Null|NULL|""|'')?([ \t]+#[^\n]*)?(\r?)$/m, (_m, key: string, comment = "", cr: string) => `${key} ${value}${comment}${cr}`),
    text.replace(/([{,][ \t]*)id[ \t]*:[ \t]*(?:~|null|Null|NULL|""|'')?[ \t]*(?=[,}])/, `$1id: ${value}`)
  );

  // A list or mapping under `id` is replaced by the id, as a seal does
  // (the parser reads it as no id); only that value changes.
  out.push(...nonScalarIdReplacements(text, value));

  const start = rootContentStart(text);
  if (start) {
    const { at, inline } = start;
    const lineStart = text.lastIndexOf("\n", at - 1) + 1;
    const lineEnd = text.indexOf("\n", at) < 0 ? text.length : text.indexOf("\n", at);
    const eol = text.slice(lineStart, lineEnd).endsWith("\r") ? "\r\n" : "\n";
    if (text[at] === "{") {
      // Flow mapping: the id becomes its first entry, after any space or line break.
      let first = at + 1;
      while (first < text.length && /\s/.test(text[first])) first += 1;
      const empty = text[first] === "}";
      out.push(`${text.slice(0, first)}id: ${value}${empty ? " " : ", "}${text.slice(first)}`);
    } else if (inline) {
      // The key shares its line with a marker or a tag: the id and the key move to lines of their own.
      out.push(`${text.slice(0, at)}${eol}id: ${value}${eol}${text.slice(at)}`);
    } else {
      // Block mapping: a line of its own at the first key's indentation.
      out.push(`${text.slice(0, at)}id: ${value}${eol}${text.slice(lineStart, at)}${text.slice(at)}`);
    }
  }
  // Last resort, the original behavior: a first line.
  out.push(`id: ${value}\n${text}`);
  return out.filter((candidate) => candidate !== text).map((candidate) => bom + candidate);
}

/**
 * The fence with `id` written in, leaving every other byte as the author wrote
 * it: a null or empty `id` key gets the value, a flow mapping gets it as its
 * first entry, a block mapping as a line before its first key (after any
 * comments, directive, document marker, tag or anchor). Null when the fence
 * already names an id, or when no candidate reads back with that id and
 * every other key unchanged. A list or mapping under `id` (which the parser
 * reads as no id) is replaced by the id, as a seal already does. When no
 * in-place write fits, the fence is rewritten with the id set (as a seal
 * does), accepted only if it reads back as the same question. So a vote is
 * never stored under an id the fence does not carry. Never throws; null only
 * when the fence names an id already or not even a rewrite reads back.
 */
export function withDecisionId(body: string, id: string): string | null {
  try {
    const source = parseDecisionFence(body);
    if (!source || decisionExplicitId(source) !== null) return null;
    const others = (raw: Record<string, unknown>) =>
      canonicalJson(Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "id")));
    const expected = others(source.raw);
    const fingerprint = decisionQuestionFingerprint(source);
    for (const next of idInsertions(body, id)) {
      const reread = parseDecisionFence(next);
      if (reread && decisionExplicitId(reread) === id && others(reread.raw) === expected && decisionQuestionFingerprint(reread) === fingerprint) return next;
    }
    // No in-place write fits this layout: rewrite the fence with the id set,
    // as a seal does. Layout and comments in this one fence are lost; the
    // question must read back the same.
    const rewritten = serializeDecisionFence({ ...source, id });
    const reread = parseDecisionFence(rewritten);
    return reread && decisionExplicitId(reread) === id && decisionQuestionFingerprint(reread) === fingerprint ? rewritten : null;
  } catch (error) {
    // Never into the editor update: a body nothing here can write keeps no id.
    console.warn("[decisionFence] could not write an id into a decision block", error);
    return null;
  }
}

const SEALED_KEYS = new Set([
  "resolved",
  "resolvedAt",
  "resolvedBy",
  "resolvedFrom",
  "removed",
  "score",
  "distribution",
  "votes",
]);

/**
 * The fence with its answer removed, so the question can be answered again:
 * the top-level lines of every sealed key (`resolved`, `resolvedAt`,
 * `resolvedBy`, `votes`, and `resolvedFrom`, `removed`, `score`,
 * `distribution` when a seal wrote them) and the lines nested under them.
 * Every other line is kept as written. Null when the block is not sealed, or
 * when the sealed keys cannot be removed as whole lines (a flow mapping, a
 * comment on a removed line); the check at the end re-parses and accepts the
 * result only if nothing but the seal changed.
 */
export function reopenDecisionFence(body: string): string | null {
  const before = parseDecisionFence(body);
  if (!before?.sealed) return null;
  const lines = body.split("\n");
  const kept: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const key = /^([A-Za-z_][\w-]*)\s*:(.*)$/.exec(line.replace(/\r$/, ""));
    if (!key || !SEALED_KEYS.has(key[1])) {
      kept.push(line);
      index += 1;
      continue;
    }
    const rest = key[2].trim();
    // A comment on the removed line would be lost with it.
    if (/(^|\s)#/.test(rest.replace(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'/g, ""))) return null;
    index += 1;
    // Lines nested under the key: indented, or a block list at column 0 under
    // a key with no inline value.
    while (index < lines.length) {
      const next = lines[index].replace(/\r$/, "");
      if (next.trim() === "") break;
      if (/^\s/.test(next) || (rest === "" && /^-(\s|$)/.test(next))) {
        // A comment of its own on a nested line is not answer data; removing
        // it would lose it, so the layout is refused.
        if (next.trim().startsWith("#")) return null;
        index += 1;
        continue;
      }
      break;
    }
  }
  const result = kept.join("\n");
  const after = parseDecisionFence(result);
  if (!after || after.sealed) return null;
  const strip = (raw: Record<string, unknown>) =>
    canonicalJson(Object.fromEntries(Object.entries(raw).filter(([key]) => !SEALED_KEYS.has(key))));
  if (strip(after.raw) !== strip(before.raw)) return null;
  if (Object.keys(after.raw).some((key) => SEALED_KEYS.has(key))) return null;
  return result;
}

/**
 * Parses a fence body.
 *
 * Returns `null` only when the body is not a YAML mapping at all -- a fence
 * with a missing `ask` or an unrecognized `type` still parses, because a block
 * that renders as a broken decision is recoverable and one that silently
 * becomes a code block is not. Callers decide how to present an incomplete one.
 */
export function parseDecisionFence(body: string): DecisionBlockSource | null {
  let loaded: unknown;
  try {
    loaded = yaml.load(body);
  } catch {
    return null;
  }

  const parsed = asRecord(loaded);
  if (!parsed) return null;
  // `id: 123` is the id "123", kept as written.
  const id = writtenId(body, parsed.id);
  const raw = id === undefined || id === parsed.id ? parsed : { ...parsed, id };

  const rawType = raw.type;
  const type = isDecisionAskType(rawType) ? rawType : "singleSelect";

  const source: DecisionBlockSource = {
    // Replaced below by one derived from the question when the fence has none.
    id: id ?? "",
    ask: asString(raw.ask) ?? "",
    type,
    entries: parseEntries(raw),
    asked: asStringList(raw.asked),
    visibility:
      raw.visibility === "hiddenUntilAnswered" || raw.visibility === "open"
        ? raw.visibility
        : decisionDefaultVisibility(type),
    raw,
  };
  if (typeof rawType === "string" && !isDecisionAskType(rawType)) {
    source.unrecognizedType = rawType;
  }

  const description = asString(raw.description);
  if (description !== undefined) source.description = description;

  const allowOther = asBoolean(raw.allowOther);
  if (allowOther !== undefined) source.allowOther = allowOther;

  const numericKeys = [
    "minSelected",
    "maxSelected",
    "minItems",
    "minLength",
    "maxLength",
    "min",
    "max",
    "step",
  ] as const;
  for (const key of numericKeys) {
    const value = asNumber(raw[key]);
    if (value !== undefined) source[key] = value;
  }

  const seed = asString(raw.seed);
  if (seed !== undefined) source.seed = seed;
  if (raw.format === "markdown" || raw.format === "plain")
    source.format = raw.format;
  const placeholder = asString(raw.placeholder);
  if (placeholder !== undefined) source.placeholder = placeholder;
  const minLabel = asString(raw.minLabel);
  if (minLabel !== undefined) source.minLabel = minLabel;
  const maxLabel = asString(raw.maxLabel);
  if (maxLabel !== undefined) source.maxLabel = maxLabel;

  const sealed = parseSealed(raw);
  if (sealed) source.sealed = sealed;

  if (id === undefined) source.id = deriveDecisionId(source);
  return source;
}

export interface SealDecisionInput {
  /** Server-pinned private responses must never become shared fence details. */
  privateMode?: boolean;
  outcome: DecisionResolvedValue;
  resolvedBy: string;
  resolvedAt: Date;
  votes: readonly DecisionVote[];
  /** `editText` only: the voter whose proposal was accepted. */
  resolvedFrom?: string;
}

/** What a host needs to seal a block on its own: `SealDecisionInput` less the time, which the host stamps when it writes. */
export type DecisionSealInput = Omit<SealDecisionInput, "resolvedAt">;

/**
 * Keys sorted at every level, so the string does not depend on key order.
 * YAML aliases can make a value contain itself (`extra: &a [*a]`); a value
 * already being written further up is written as `"[circular]"`, so this
 * always terminates. Shared values that are not cyclic are written in full.
 */
function canonicalJson(value: unknown, ancestors: Set<object> = new Set()): string {
  if (value !== null && typeof value === "object") {
    if (ancestors.has(value)) return '"[circular]"';
    ancestors.add(value);
    try {
      if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry, ancestors)).join(",")}]`;
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key], ancestors)}`)
        .join(",")}}`;
    } finally {
      ancestors.delete(value);
    }
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * A deterministic string over everything that defines what a person read
 * when they answered: the ask, description, type, each entry with all of its
 * fields, and the constraint keys. Two renders of the same question give the
 * same string however the YAML was ordered; a rewritten question gives a
 * different one. Excludes `id`, `asked` and every sealed key, so writing an
 * id or a seal does not change it.
 *
 * Pure (no React, no editor), so Electron main can verify that the block it
 * is about to seal is the question the person saw.
 */
export function decisionQuestionFingerprint(source: DecisionBlockSource): string {
  return canonicalJson({
    ask: source.ask,
    description: source.description,
    type: source.unrecognizedType ?? source.type,
    entries: source.entries.map((entry) => ({
      ...(entry.raw ?? {}),
      id: entry.id,
      label: entry.label,
      title: entry.title,
      description: entry.description,
      subtitle: entry.subtitle,
      badge: entry.badge,
      artifact: entry.artifact,
      removable: entry.removable,
      defaultChecked: entry.defaultChecked,
    })),
    allowOther: source.allowOther,
    minSelected: source.minSelected,
    maxSelected: source.maxSelected,
    minItems: source.minItems,
    minLength: source.minLength,
    maxLength: source.maxLength,
    min: source.min,
    max: source.max,
    step: source.step,
    minLabel: source.minLabel,
    maxLabel: source.maxLabel,
    seed: source.seed,
    format: source.format,
    placeholder: source.placeholder,
    visibility: source.visibility,
  });
}

export type SealDecisionResult =
  | { ok: true; content: string; source: DecisionBlockSource }
  | { ok: false; reason: DecisionSealBlockedReason | "unparseable" };

/**
 * Seals a fence, given the fence's *current* text.
 *
 * Takes the live content rather than a parsed source on purpose. Sealing is the
 * one operation here that overwrites a durable record, and the thing that must
 * not happen is two clients each appending a `resolved:` line because both were
 * looking at a stale copy. Passing the text forces the caller to re-read the
 * node inside its write transaction, so the guard sees whatever a peer just
 * committed rather than whatever this client rendered a minute ago.
 *
 * Pure, so the guard can be tested without an editor, a Y.Doc, or two clients.
 */
export function sealDecisionFence(
  currentContent: string,
  input: SealDecisionInput
): SealDecisionResult {
  const live = parseDecisionFence(currentContent);
  if (!live) return { ok: false, reason: "unparseable" };

  const check = checkDecisionSeal(live, input.outcome);
  if (!check.ok) return { ok: false, reason: check.reason ?? "noOutcome" };

  const sealed = buildDecisionSealedRecord({
    source: live,
    outcome: input.outcome,
    resolvedBy: input.resolvedBy,
    resolvedAt: input.resolvedAt,
    votes: input.votes,
    ...(input.resolvedFrom !== undefined
      ? { resolvedFrom: input.resolvedFrom }
      : {}),
  });

  if (input.privateMode) {
    sealed.votes = [];
    delete sealed.resolvedFrom;
    delete sealed.score;
    delete sealed.distribution;
  }
  const next: DecisionBlockSource = { ...live, sealed };
  return { ok: true, content: serializeDecisionFence(next), source: next };
}

/**
 * Rewrites a seal from an authoritative CRDT claim. Unlike `sealDecisionFence`,
 * this may replace an already-rendered seal after two offline claimants merge;
 * both peers then write the same winning claim and the same converged vote set.
 */
export function reconcileDecisionFence(
  currentContent: string,
  input: SealDecisionInput
): SealDecisionResult {
  const live = parseDecisionFence(currentContent);
  if (!live) return { ok: false, reason: "unparseable" };
  const unsealed: DecisionBlockSource = { ...live };
  delete unsealed.sealed;
  const check = checkDecisionSeal(unsealed, input.outcome);
  if (!check.ok) return { ok: false, reason: check.reason ?? "noOutcome" };
  const sealed = buildDecisionSealedRecord({
    source: unsealed,
    outcome: input.outcome,
    resolvedBy: input.resolvedBy,
    resolvedAt: input.resolvedAt,
    votes: input.votes,
    ...(input.resolvedFrom !== undefined
      ? { resolvedFrom: input.resolvedFrom }
      : {}),
  });
  if (input.privateMode) {
    sealed.votes = [];
    delete sealed.resolvedFrom;
    delete sealed.score;
    delete sealed.distribution;
  }
  const next: DecisionBlockSource = { ...live, sealed };
  return { ok: true, content: serializeDecisionFence(next), source: next };
}

function entryToRaw(entry: DecisionEntrySource): Record<string, unknown> {
  const out: Record<string, unknown> = { ...entry.raw, id: entry.id };
  if (entry.label !== undefined) out.label = entry.label;
  if (entry.title !== undefined) out.title = entry.title;
  if (entry.description !== undefined) out.description = entry.description;
  if (entry.subtitle !== undefined) out.subtitle = entry.subtitle;
  if (entry.badge !== undefined) out.badge = entry.badge;
  if (entry.removable !== undefined) out.removable = entry.removable;
  if (entry.defaultChecked !== undefined)
    out.defaultChecked = entry.defaultChecked;
  // Last, because it is the longest value and pushes the readable fields down.
  if (entry.artifact !== undefined) out.artifact = entry.artifact;
  return out;
}

/**
 * Rebuilds the fence body.
 *
 * Starts from `raw` so unrecognized keys survive, overwrites the modeled ones,
 * and emits in `KNOWN_KEY_ORDER` with anything unknown appended in its original
 * relative order. Emitting in a fixed order is what makes the round trip
 * idempotent: without it, a parse/serialize cycle would reshuffle keys and
 * every save would produce a spurious diff.
 */
export function serializeDecisionFence(source: DecisionBlockSource): string {
  const out: Record<string, unknown> = { ...source.raw };

  out.id = source.id;
  out.ask = source.ask;
  out.type = source.unrecognizedType ?? source.type;

  if (source.description !== undefined) out.description = source.description;
  else delete out.description;

  // The entry list is written under whichever key the author used, so a fence
  // hand-written with `items:` does not silently become `options:` on first save.
  const entryKey = Array.isArray(source.raw.items) ? "items" : "options";
  const otherEntryKey = entryKey === "items" ? "options" : "items";
  delete out[otherEntryKey];
  if (source.entries.length > 0) out[entryKey] = source.entries.map(entryToRaw);
  else delete out[entryKey];

  const optionalScalars = [
    "allowOther",
    "minSelected",
    "maxSelected",
    "minItems",
    "seed",
    "format",
    "placeholder",
    "minLength",
    "maxLength",
    "min",
    "max",
    "step",
    "minLabel",
    "maxLabel",
  ] as const;
  for (const key of optionalScalars) {
    const value = source[key];
    if (value !== undefined) out[key] = value;
    else delete out[key];
  }

  if (source.asked.length > 0) out.asked = source.asked;
  else delete out.asked;

  // Only written when it differs from the type's default, so the common fence
  // stays short and the key means "the author overrode this".
  if (source.visibility !== decisionDefaultVisibility(source.type)) {
    out.visibility = source.visibility;
  } else {
    delete out.visibility;
  }

  const sealedKeys = [
    "resolved",
    "resolvedAt",
    "resolvedBy",
    "resolvedFrom",
    "removed",
    "score",
    "distribution",
    "votes",
  ] as const;
  for (const key of sealedKeys) delete out[key];

  if (source.sealed) {
    const sealed = source.sealed;
    out.resolved = sealed.resolved;
    out.resolvedAt = sealed.resolvedAt;
    out.resolvedBy = sealed.resolvedBy;
    if (sealed.resolvedFrom !== undefined)
      out.resolvedFrom = sealed.resolvedFrom;
    if (sealed.removed && sealed.removed.length > 0)
      out.removed = sealed.removed;
    if (sealed.score !== undefined) out.score = sealed.score;
    if (sealed.distribution && Object.keys(sealed.distribution).length > 0) {
      out.distribution = sealed.distribution;
    }
    if (sealed.votes.length > 0) {
      out.votes = sealed.votes.map((vote) => ({ [vote.voter]: vote.value }));
    }
  }

  const ordered: Record<string, unknown> = {};
  for (const key of KNOWN_KEY_ORDER) {
    if (key in out) ordered[key] = out[key];
  }
  for (const key of Object.keys(out)) {
    if (!KNOWN_KEYS.has(key)) ordered[key] = out[key];
  }

  return yaml
    .dump(ordered, {
      // Long asks and seeded prose must not be hard-wrapped: a fold would
      // change the text on every round trip through the parser.
      lineWidth: -1,
      noRefs: true,
      quotingType: '"',
    })
    .trimEnd();
}
