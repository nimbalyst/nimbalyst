/**
 * Whether a Bash command line provably leaves workspace files unchanged.
 *
 * Agents read files with `cat`, `grep` and `sed -n` far more often than they
 * change them with a script, and each command treated as a writer costs a Git
 * snapshot of every checkout in the workspace. Both lists are allowlists:
 * syntax or a program not covered here counts as a writer, so a misjudgement
 * costs one snapshot rather than a missing file link.
 */

/** Stands in for a variable's value, which could be any text, including an option. */
const EXPANDED = '\0';

/** Programs that cannot write a file or run another program, whatever their arguments. */
const READERS = new Set([
  '[', 'basename', 'cat', 'cd', 'cmp', 'comm', 'cut', 'date', 'df', 'diff', 'dirname', 'du', 'echo', 'egrep',
  'false', 'fgrep', 'grep', 'head', 'jq', 'ls', 'md5sum', 'nl', 'printf', 'pwd', 'readlink', 'realpath',
  'sha256sum', 'sleep', 'stat', 'tac', 'tail', 'test', 'tr', 'true', 'type', 'wc', 'which',
]);

/** Programs that read unless given one of these options. Abbreviated long options are covered. */
const WRITING_OPTIONS: Record<string, RegExp> = {
  find: /^-(exec|ok|delete|fprint|fls)/,
  rg: /^--(pre|hostname-bin)/,
  sort: /^(-[^-]*[oT]|--[cot])/,
};

const GIT_READERS = new Set([
  'blame', 'cat-file', 'check-ignore', 'describe', 'diff', 'grep', 'log', 'ls-files', 'ls-tree', 'merge-base',
  'name-rev', 'rev-list', 'rev-parse', 'shortlog', 'show', 'status',
]);
/** `--output`, external diff and textconv programs, and opening matches in a pager. */
const GIT_WRITING_OPTIONS = /^(-O|--(ou|op|ext|textc))/;

/** Splits into simple commands, or returns undefined for syntax this does not model. */
function simpleCommands(line: string): string[][] | undefined {
  const commands: string[][] = [[]];
  let word: string | undefined;
  let quoted = false;
  const endWord = () => {
    if (word !== undefined) commands[commands.length - 1].push(word);
    word = undefined;
  };
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    const rest = line.slice(i);
    if (char === '`') return undefined;
    if (char === '$') {
      const variable = /^\$(\w+|\{\w+\}|[?#@*!$-])/.exec(rest);
      // `$(`, `${x:-y}`, `$[`, and outside quotes `$'` and `$"`.
      if (!variable && (quoted ? /^\$[({[]/ : /^\$[({['"]/).test(rest)) return undefined;
      word = (word ?? '') + (variable ? EXPANDED : char);
      if (variable) i += variable[0].length - 1;
    } else if (char === '"') {
      quoted = !quoted;
      word ??= '';
    } else if (char === '\\') {
      const next = line[++i];
      if (next === undefined) return undefined;
      if (next !== '\n') word = (word ?? '') + (quoted && !'$`"\\'.includes(next) ? char : '') + next;
    } else if (quoted) {
      word += char;
    } else if (char === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return undefined;
      word = (word ?? '') + line.slice(i + 1, end);
      i = end;
    } else if (/[(){}]/.test(char) || (char === '#' && word === undefined)) {
      return undefined;
    } else if (/[<>&]/.test(char)) {
      // The only redirections that create nothing: to /dev/null, between descriptors, and from a file.
      const redirect = /^(&?>>?[ \t]*\/dev\/null(?![^\s;|&])|>&\d(?![^\s;|&])|<(?![<>(&]))/.exec(rest);
      if (redirect) {
        if (word !== undefined && /^\d$/.test(word)) word = undefined;
        i += redirect[0].length - 1;
      } else if (char !== '&') return undefined;
      endWord();
      if (!redirect) commands.push([]);
    } else if (/[;|\n]/.test(char)) {
      endWord();
      commands.push([]);
    } else if (/\s/.test(char)) {
      endWord();
    } else {
      word = (word ?? '') + char;
    }
  }
  if (quoted) return undefined;
  endWord();
  return commands.filter((words) => words.length > 0);
}

function isReader([program, ...args]: string[]): boolean {
  if (READERS.has(program)) return true;
  // From here on an option decides, so an argument whose text is unknown could be one.
  if (args.some((arg) => arg.includes(EXPANDED))) return false;
  if (Object.hasOwn(WRITING_OPTIONS, program)) return !args.some((arg) => WRITING_OPTIONS[program].test(arg));
  // sed scripts can write files and run programs; only printing line ranges is recognized.
  if (program === 'sed') {
    return args[0] === '-n' && /^((\d+|\$)(,(\d+|\$))?p;?)+$/.test(args[1] ?? '') && !args.slice(2).some((arg) => arg.startsWith('-'));
  }
  if (program !== 'git') return false;
  while (args[0]?.startsWith('-')) {
    const option = args.shift();
    if (option === '-C') args.shift();
    else if (option !== '--no-pager' && option !== '--no-optional-locks') return false;
  }
  return GIT_READERS.has(args[0]) && !args.some((arg) => GIT_WRITING_OPTIONS.test(arg));
}

export function isReadOnlyShellCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const commands = simpleCommands(command);
  return !!commands?.length && commands.every(isReader);
}
