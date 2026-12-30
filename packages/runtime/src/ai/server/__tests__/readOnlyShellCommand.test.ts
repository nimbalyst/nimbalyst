// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { isReadOnlyShellCommand } from '../readOnlyShellCommand';

describe('isReadOnlyShellCommand', () => {
  it.each([
    'cat a.ts',
    'cd /repo && sed -n 1,80p a.ts; echo ---; ls -la src 2>&1 | head',
    "sed -n '5,$p' a.ts",
    'grep -rn "a > b | c" src 2>/dev/null | wc -l',
    "grep 'foo(bar)' src/a.ts &>/dev/null",
    'find . -name "*.ts" -not -path "./node_modules/*"',
    'ls "/c/My Repo"',
    'cat "$FILE" b.ts',
    'wc -l < a.ts', 'cat <a.ts | head -5', 'cat < src/a.ts; ls', 'grep foo 0< a.ts',
    'ls | sort -rn -k2',
    'grep "cost$" a.ts', "grep '[a-z]$' a.ts",
    'cat a.txt', 'ls -la', 'grep -n foo src/*.ts', 'head -20 file | wc -l', 'cd sub && ls', 'cat a.txt\nls', 'cat a.txt;\n\nls &\n', '>/dev/null cat a.txt', 'cat ~/a.txt', "find . -name '*~'",
    'cat *.md', 'ls *', 'wc -l *', 'cat file[0-9].txt', "find . -name '*.ts'", 'sort "a[1].txt"', 'sort a.txt 2>/dev/null',
  ])('reads: %s', (command) => {
    expect(isReadOnlyShellCommand(command)).toBe(true);
  });

  it.each([
    // Redirections and embedded commands.
    'cat a > b', 'cat a >> b', 'echo x>b', 'ls 2>err.log', 'ls &>b', 'ls >&b', 'ls >&1b', 'ls > /dev/nullx', 'cat <> a',
    'cat $(gen)', 'cat `gen`', 'echo "$(gen)"', 'cat <(gen)', 'echo ${x:=$(gen)}', 'cat <<EOF\nx\nEOF',
    // Something after a harmless start.
    'cat a; rm a', 'cat a && node gen.js', 'cat a | tee b', 'cat a | xargs rm', 'cat a & rm a', 'cat a\nrm a', '(rm a)', 'f() { rm a; }',
    // Quoting that would hide a command if misread.
    "cat a # it's\nrm b # it's", "echo $'\\'' ; rm b #'", 'echo "\\"; rm b #"\nrm c', "cat 'a", 'cat "a',
    // Options that write or run a program.
    'sed -i s/a/b/ a', "sed '-i' s/a/b/ a", "sed -n 'w b' a", 'sed -n 1p -i a', 'sed -n 1e a', 'sort -o a a', 'sort -uo a a', 'sort --outp=a a',
    'find . -delete', 'find . -exec rm x', 'find . -fprintf a x', 'sort --compress-program=./gen a',
    // `<` whose target is not the last word, is not plain text, or has no command before it.
    '<cat touch pwned', '< cat touch pwned', '0<cat touch pwned', "<'cat' touch pwned", '<ls rm a.txt', '>/dev/null <cat touch pwned',
    '<find touch pwned', 'cd sub && <cat touch pwned', "sed -n <1p 'w pwned' a.txt", "sed -n <1p 's/alpha/ALPHA/w pwned' a.txt",
    'cat < a.txt b.txt', 'cat < a.txt > b.txt', 'cat < "$F"', 'cat < a* b', 'ls; < a.txt', '< a.txt',
    // A redirect with no command: zsh runs the program its NULLCMD names.
    'echo ok | >/dev/null', 'echo ok; >/dev/null', 'echo ok | 1>/dev/null', 'echo ok | &>/dev/null', 'echo ok | >&2', 'echo ok && >>/dev/null', '>/dev/null\ncat a',
    // A line continuation can split `$(` and the like.
    'echo "$\\\n(touch pwned)"', 'cat "$\\\n(touch pwned)"', 'echo "$\\\n{x:=$\\\n(touch pwned)}"', 'echo "$\\\n[$\\\n(touch pwned)]"',
    "echo $\\\n'\\'' ; touch pwned #'", 'cat <\\\n<cat\necho "$\\\n(touch pwned)"\ncat', 'cat a \\\n  b', 'cat a \\\r\n  b',
    // zsh evaluates arithmetic in these builtins, and in a subscript after a variable, even when quoted.
    "test -t 'psvar[$(touch pwned)]'", "[ -t 'psvar[$(touch pwned)]' ]", "test -t 'psvar[`touch pwned`]'",
    "printf '%d' 'psvar[$(touch pwned)]'", "printf '%i' 'psvar[$(touch pwned)]'", "printf '%u' 'psvar[$(touch pwned)]'",
    "printf '%o' 'psvar[$(touch pwned)]'", "printf '%x' 'path[$(touch pwned)]'", "printf '%f' 'psvar[$(touch pwned)]'",
    "printf '%*s' 'psvar[$(touch pwned)]' hi", "printf '%.*s' 'psvar[$(touch pwned)]' hi", "printf '%d' 'psvar[`touch pwned`]'",
    '[ -f a.ts ]', "printf 'hi'", 'test -f a.ts',
    "echo $psvar['$(touch pwned)']", "echo $#path['$(touch pwned)']", "echo $?['$(touch pwned)']", "echo $@['$(touch pwned)']",
    // Control characters and spaces the shells read as part of a word.
    'echo hi >&1\r\n', 'echo hi >&1\x0bout.txt', 'echo hi >&1\x0cout.txt', 'cat a.txt >&1\u00a0out.txt', 'cat a.txt >/dev/null\u2003x',
    'cat a.txt\r\n', 'cat a\0b', 'cat a\x85b',
    // An unquoted pattern can expand to a file named like an option.
    'sort *', 'sort -? out.txt a.txt', 'sort -[n-p] out.txt a.txt', 'sort --* a.txt', 'find . -del*', 'find . -ex* touch pwned \\;',
    "printf -? 'a[$(touch pwned)]' x", "test -? 'a[$(touch pwned)]'", 'sed -n 1p *', 'sort {-o,b} a', 'find . -name *.ts', 'sort ^zzz', 'sort x#-o a',
    'sort ~ out.txt a.txt', 'find . ~', "sed -n '1,2p' ~ a.txt",
    // A quoted digit before a redirect, or any digit before `&>`, is a word: here the program to run.
    "'1'>/dev/null cat a.txt", '1&>/dev/null cat a.txt',
    "test -v 'a[$(gen)]'", "[ -v 'a[$(gen)]' ]", "printf -v 'a[$(gen)]' x", 'printf $OPTS x',
    'sort $OPTS a', 'sed "$S" a', '"$cmd" a',
    // Programs whose configuration can name another program to run, whatever the command line says.
    'rg foo src', 'rg --pre ./gen x', 'cat a | rg foo',
    'git diff', 'git log --oneline -5', 'git show HEAD', 'git status', 'git blame a', 'git grep x', 'git ls-files', 'git rev-parse HEAD',
    'git -C "/c/My Repo" --no-pager diff --no-ext-diff --no-textconv', 'cd /repo && git log | head',
    // Programs and Git commands not on the list, or that may not be the program they look like.
    'node x.js', 'pnpm test', './cat a', 'PATH=. cat a', 'git checkout .', 'git stash', 'git -c core.pager=./x log', 'git', 'git --version',
    'uniq a b', 'awk 1 a', 'tee a', 'constructor', '', '   ',
  ])('may write: %s', (command) => {
    expect(isReadOnlyShellCommand(command)).toBe(false);
  });

  it('treats a missing command as a writer', () => {
    expect(isReadOnlyShellCommand(undefined)).toBe(false);
  });
});
