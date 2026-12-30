/**
 * Whether a Bash command line provably leaves workspace files unchanged.
 *
 * Agents read files with `cat`, `grep` and `sed -n` far more often than they
 * change them with a script, and each command treated as a writer costs a Git
 * snapshot of every checkout in the workspace. Both lists are allowlists:
 * syntax or a program not covered here counts as a writer, so a misjudgement
 * costs one snapshot rather than a missing file link.
 *
 * `git` and `rg` are left out on purpose. Their configuration can name programs
 * to run that the command line does not show: diff, textconv and filter drivers,
 * an fsmonitor hook, a transport for missing objects, a ripgrep preprocessor.
 * Add a program here only if no config file or environment variable can do that.
 */

/**
 * Text the splitter below would read differently from a shell, so the whole
 * command counts as a writer: a control character or a space other than space,
 * tab and newline; a line continuation, which can split `$(`; and a subscript
 * on a variable, where zsh runs a `$(...)` even when it is quoted.
 */
const UNMODELED = /[\x00-\x08\x0b-\x1f\x7f-\x9f]|[^\S \t\n]|\\\n|\$[^\s'"]*\[/;

/** Stands in for a variable's value, an unquoted pattern's matches or `~`, which could be any text, including an option. */
const EXPANDED = '\0';

/**
 * Programs that cannot write a file or run a configured program, whatever their
 * arguments. `test`, `[` and `printf` are not here: zsh evaluates some of their
 * arguments as arithmetic, which can run a command, and `printf` can set a variable.
 */
const READERS = new Set([
  'basename', 'cat', 'cd', 'cmp', 'comm', 'cut', 'date', 'df', 'diff', 'dirname', 'du', 'echo', 'egrep',
  'false', 'fgrep', 'grep', 'head', 'jq', 'ls', 'md5sum', 'nl', 'pwd', 'readlink', 'realpath',
  'sha256sum', 'sleep', 'stat', 'tac', 'tail', 'tr', 'true', 'type', 'wc', 'which',
]);

/** Programs that read unless given one of these options. Abbreviated long options are covered. */
const WRITING_OPTIONS: Record<string, RegExp> = {
  find: /^-(exec|ok|delete|fprint|fls)/,
  sort: /^(-[^-]*[oT]|--[cot])/,
};

/** Splits into simple commands, or returns undefined for syntax this does not model. */
function simpleCommands(line: string): string[][] | undefined {
  if (UNMODELED.test(line)) return undefined;
  const commands: string[][] = [[]];
  const redirected: string[][] = [];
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
      word = (word ?? '') + (quoted && !'$`"\\'.includes(next) ? char : '') + next;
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
      // The only redirections that create nothing: to /dev/null, between descriptors, and from a plainly named
      // file that ends the command, so its name cannot be taken for a program or an argument.
      const redirect = /^(&?>>?[ \t]*\/dev\/null(?![^\s;|&])|>&\d(?![^\s;|&])|<[ \t]*[\w./~@%+:,-]+(?=[ \t]*([;|&\n]|$)))/.exec(rest);
      // An unquoted digit just before `<` or `>` is the descriptor, not a word.
      if (redirect && char !== '&' && word !== undefined && /^\d$/.test(word) && /(^|[\s;|&])\d$/.test(line.slice(0, i))) word = undefined;
      endWord();
      if (redirect) {
        redirected.push(commands[commands.length - 1]);
        i += redirect[0].length - 1;
      } else if (char === '&') commands.push([]);
      else return undefined;
    } else if (/[;|\n]/.test(char)) {
      endWord();
      commands.push([]);
    } else if (/\s/.test(char)) {
      endWord();
    } else {
      word = (word ?? '') + (/[*?[^#~]/.test(char) ? EXPANDED : char);
    }
  }
  if (quoted) return undefined;
  endWord();
  // For a redirection with no command, zsh runs the program that NULLCMD or READNULLCMD names.
  if (redirected.some((words) => words.length === 0)) return undefined;
  return commands.filter((words) => words.length > 0);
}

function isReader([program, ...args]: string[]): boolean {
  if (READERS.has(program)) return true;
  // From here on an option decides, so an argument whose text is unknown could be one.
  if (args.some((arg) => arg.includes(EXPANDED))) return false;
  if (Object.hasOwn(WRITING_OPTIONS, program)) return !args.some((arg) => WRITING_OPTIONS[program].test(arg));
  // sed scripts can write files and run programs; only printing line ranges is recognized.
  return program === 'sed' && args[0] === '-n' && /^((\d+|\$)(,(\d+|\$))?p;?)+$/.test(args[1] ?? '')
    && !args.slice(2).some((arg) => arg.startsWith('-'));
}

export function isReadOnlyShellCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const commands = simpleCommands(command);
  return !!commands?.length && commands.every(isReader);
}
