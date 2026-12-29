import path from 'path';

/**
 * Infer a session worktree path from a file path an agent touched.
 *
 * This is the safety gate that lets a session ADOPT a worktree it created
 * mid-run (so diffs, local-history baselines, and file watchers follow it).
 * A path observed in model output is only trusted when it lives under the
 * session's own `<workspace>_worktrees/<name>` namespace: absolute escapes,
 * `..` traversal, and other projects' worktrees are all rejected, and the
 * resolved worktree can never leave that namespace. Adoption therefore cannot
 * be steered outside the current project, and the parent-project permission
 * boundary (via resolveProjectPath) is preserved.
 *
 * Returns the worktree root, or null when the path is not a trusted worktree.
 */
export function inferWorktreePathFromFilePath(
  workspacePath: string,
  filePath: string
): string | null {
  if (!workspacePath || !filePath) return null;
  const normalizedWorkspace = path.normalize(workspacePath);
  const normalizedFile = path.normalize(filePath);
  const worktreePrefix = `${normalizedWorkspace}_worktrees${path.sep}`;
  if (!normalizedFile.startsWith(worktreePrefix)) return null;

  const remainder = normalizedFile.slice(worktreePrefix.length);
  const worktreeName = remainder.split(path.sep)[0];
  if (!worktreeName || worktreeName.includes('..')) return null;

  const worktreePath = path.resolve(path.join(`${normalizedWorkspace}_worktrees`, worktreeName));
  if (!worktreePath.startsWith(worktreePrefix.slice(0, -1))) return null;
  return worktreePath;
}

type ShellQuote = '"' | "'" | "$'";

const NAME_END = /[\s'"`;&|()<>\\/]/;

/** A name inside each kind of quote, with the escapes that quote allows. */
const QUOTED_NAME: Record<ShellQuote, RegExp> = {
  '"': path.sep === '/' ? /^(?:\\["$`]|[^"\\/\r\n])*/ : /^[^"\\/\r\n]*/,
  "'": /^[^'\\/\r\n]*/,
  "$'": /^(?:\\['";&|()<> ]|[^'\\/\r\n])*/,
};

/**
 * The quote still open at `end`, and where its content starts, or null when
 * `end` is unquoted. One forward pass over `text`.
 */
function openQuoteAt(text: string, end: number): { quote: ShellQuote; start: number } | null {
  const frames: Array<{ close: ShellQuote | ')' | '`'; start: number }> = [];
  for (let i = 0; i < end; i++) {
    const char = text[i];
    const top = frames[frames.length - 1]?.close;
    if (top === "'" || top === "$'") {
      if (char === '\\' && top === "$'") i++;
      else if (char === "'") frames.pop();
    } else if (char === '\\') {
      // On Windows a backslash is a path separator, except in `\"` within quotes.
      if (path.sep === '/' || (top === '"' && text[i + 1] === '"')) i++;
    } else if (char === top) {
      frames.pop();
    } else if (char === '`') {
      frames.push({ close: '`', start: i + 1 });
    } else if (top === '"') {
      if (char === '$' && text[i + 1] === '(') frames.push({ close: ')', start: ++i + 1 });
    } else if (char === '(') {
      frames.push({ close: ')', start: i + 1 });
    } else if (char === '"' || char === "'") {
      frames.push({ close: char, start: i + 1 });
    } else if (char === '$' && text[i + 1] === "'") {
      frames.push({ close: "$'", start: ++i + 1 });
    } else if (char === '#' && (i === 0 || /[\s;&|()]/.test(text[i - 1]))) {
      const newline = text.indexOf('\n', i);
      if (newline === -1) break;
      i = newline;
    }
  }
  const top = frames[frames.length - 1];
  return top && top.close !== ')' && top.close !== '`' ? { quote: top.close, start: top.start } : null;
}

/** Quoted text as the shell passes it on. */
function unquote(text: string, quote: ShellQuote): string {
  if (quote === "'") return text;
  if (path.sep === '\\') return text.replace(/\\"/g, '"');
  if (quote === '"') return text.replace(/\\(["\\$`])/g, '$1');
  return text.replace(/\\(.)/g, (_, char: string) => (/[nrt]/.test(char) ? '\n' : char));
}

/**
 * Read the worktree name that follows the first `prefix` in a shell command.
 *
 * The name ends at a slash and, unquoted, at whitespace, a quote, or a shell
 * operator: `cd <worktree>; ls` has no space before the semicolon (#2309).
 * Those characters are literal when escaped or when the path's own word is
 * quoted. Quotes around more than that word, as in `bash -lc "cd <worktree>; ls"`,
 * hold a nested script, which is read as a command of its own.
 */
function readWorktreeName(command: string, prefix: string): string | null {
  const idx = command.replace(/\\/g, path.sep).indexOf(prefix);
  if (idx === -1) return null;
  const after = command.slice(idx + prefix.length);

  const open = openQuoteAt(command, idx);
  if (open) {
    if (/[\s'"`;&|()<>]/.test(command.slice(open.start, idx))) {
      // Strictly shorter than `command`, so this ends.
      return readWorktreeName(unquote(command.slice(open.start), open.quote), prefix);
    }
    // The closing quote must be on the same line, or this was not a quoted path.
    const [quoted] = QUOTED_NAME[open.quote].exec(after)!;
    const closing = open.quote === '"' ? /^[^"\r\n]*"/ : /^[^'\r\n]*'/;
    if (closing.test(after.slice(quoted.length))) return unquote(quoted, open.quote);
  }

  if (path.sep === '\\') return after.split(NAME_END)[0];
  const [escaped] = after.match(/^(?:\\[^\r\n/]|[^\s'"`;&|()<>\\/])*/)!;
  return escaped.replace(/\\(.)/g, '$1');
}

/**
 * Infer a session worktree path from a shell command an agent ran (e.g. a
 * `cd .../<workspace>_worktrees/<name>` or a path argument). Same trust gate
 * as {@link inferWorktreePathFromFilePath}: only the session's own worktree
 * namespace is honored, `..` is rejected, and the result can never escape it.
 */
export function inferWorktreePathFromCommand(
  command: string | undefined,
  workspacePath: string
): string | null {
  if (!command || !workspacePath) return null;
  const normalizedWorkspace = path.normalize(workspacePath);
  const worktreePrefix = `${normalizedWorkspace}_worktrees${path.sep}`;
  const worktreeName = readWorktreeName(command, worktreePrefix);
  if (!worktreeName || worktreeName.includes('..')) return null;

  const result = path.resolve(path.join(`${normalizedWorkspace}_worktrees`, worktreeName));
  if (!result.startsWith(worktreePrefix.slice(0, -1))) return null;
  return result;
}
