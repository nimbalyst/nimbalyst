// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { isReadOnlyShellCommand } from '../readOnlyShellCommand';

describe('isReadOnlyShellCommand', () => {
  it.each([
    'cat a.ts',
    'cd /repo && sed -n 1,80p a.ts; echo ---; git log --oneline -5 2>&1 | head',
    "sed -n '5,$p' a.ts",
    'grep -rn "a > b | c" src 2>/dev/null | wc -l',
    "rg 'foo(bar)' src &>/dev/null",
    'find . -name "*.ts" -not -path "./node_modules/*"',
    'git -C "/c/My Repo" --no-pager diff --stat HEAD~1',
    'cat "$FILE" \\\n  b.ts',
    'wc -l < a.ts',
    'ls | sort -rn -k2',
    'grep "cost$" a.ts',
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
    'find . -delete', 'find . -exec rm x', 'find . -fprintf a x', 'rg --pre ./gen x', 'git diff --output=a', 'git diff --ext-diff', 'git grep -Ovim x',
    'sort $OPTS a', 'sed "$S" a', 'git log "$x"', '"$cmd" a',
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
