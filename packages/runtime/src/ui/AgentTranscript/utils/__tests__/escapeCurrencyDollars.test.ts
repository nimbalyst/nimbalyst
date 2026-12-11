// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkMath from 'remark-math';
import remarkGfm from 'remark-gfm';
import type { Root, RootContent } from 'mdast';
import { escapeCurrencyDollars } from '../escapeCurrencyDollars';

/**
 * The transcript renders through `remarkMath`, so "did we corrupt the math?" is
 * a question about the parse, not about the escaped string. Asserting on the
 * output text alone would just re-state the regex; these helpers ask the real
 * parser what the escaped source means.
 */
const mathProcessor = unified().use(remarkParse).use(remarkMath);

/**
 * Every math node the transcript's parser finds, as `[type, formula]`. A `$$`
 * run inside a paragraph yields `inlineMath`; one standing alone yields `math`.
 */
function mathNodes(source: string): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  const walk = (node: Root | RootContent): void => {
    if (node.type === 'math' || node.type === 'inlineMath') {
      found.push([node.type, node.value]);
      return;
    }
    if ('children' in node && Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child as RootContent);
      }
    }
  };
  walk(mathProcessor.runSync(mathProcessor.parse(source)) as Root);
  return found;
}

describe('escapeCurrencyDollars', () => {
  it('escapes the canonical currency-spans-text case from #462', () => {
    const input =
      'solution that generated $7M in SaaS ARR within 24 months, and supported more than $40M in ARR';
    const out = escapeCurrencyDollars(input);
    expect(out).toBe(
      'solution that generated \\$7M in SaaS ARR within 24 months, and supported more than \\$40M in ARR',
    );
  });

  it('escapes $5 to $10 style pair', () => {
    expect(escapeCurrencyDollars('cost is $5 to $10 per unit')).toBe(
      'cost is \\$5 to \\$10 per unit',
    );
  });

  it('escapes the typing-shortcut case from Greg s tests', () => {
    expect(escapeCurrencyDollars('we made $7M last year and $40M this year')).toBe(
      'we made \\$7M last year and \\$40M this year',
    );
  });

  it('preserves legitimate inline math $x = 5$', () => {
    expect(escapeCurrencyDollars('we have $x = 5$ as a fact')).toBe(
      'we have $x = 5$ as a fact',
    );
  });

  it('preserves display math $$...$$', () => {
    expect(escapeCurrencyDollars('inline $$x^2 + y^2 = z^2$$ display')).toBe(
      'inline $$x^2 + y^2 = z^2$$ display',
    );
  });

  // #1385: `$$` is a display-math delimiter, never two inline delimiters. The
  // pair rule used to read the second `$` of an opening `$$` as a currency
  // opener whenever the formula started with a digit, so `$$5x + 1$$` came out
  // as `\$\$5x + 1$$` and rendered as literal dollar signs.
  describe('numeric display math (#1385)', () => {
    it('preserves display math whose formula starts with a digit', () => {
      expect(escapeCurrencyDollars('inline $$5x + 1$$ display')).toBe('inline $$5x + 1$$ display');
    });

    it('still parses as one math node after escaping', () => {
      expect(mathNodes(escapeCurrencyDollars('inline $$5x + 1$$ display'))).toEqual([
        ['inlineMath', '5x + 1'],
      ]);
    });

    it('preserves a multi-line numeric display block', () => {
      const input = '$$\n5x + 1 = 26\n$$';
      expect(escapeCurrencyDollars(input)).toBe(input);
      expect(mathNodes(input)).toEqual([['math', '5x + 1 = 26']]);
    });

    it('escapes currency on the same line without touching the formula', () => {
      const out = escapeCurrencyDollars('costs $5 to $10 given $$2x = 4$$ today');
      expect(out).toBe('costs \\$5 to \\$10 given $$2x = 4$$ today');
      expect(mathNodes(out)).toEqual([['inlineMath', '2x = 4']]);
    });

    it('escapes a currency pair that follows a numeric display block', () => {
      const out = escapeCurrencyDollars('$$3x$$ then $7M grew to $40M');
      expect(out).toBe('$$3x$$ then \\$7M grew to \\$40M');
      expect(mathNodes(out)).toEqual([['inlineMath', '3x']]);
    });

    it('leaves numeric display math inside a fenced block alone', () => {
      const input = '```md\n$$5x + 1$$\n```';
      expect(escapeCurrencyDollars(input)).toBe(input);
    });
  });

  it('preserves already-escaped currency \\$5 \\$10', () => {
    expect(escapeCurrencyDollars('cost is \\$5 to \\$10 per unit')).toBe(
      'cost is \\$5 to \\$10 per unit',
    );
  });

  it('handles mixed math and currency in the same line', () => {
    const out = escapeCurrencyDollars('the cost was $5 to $10 and $x = 5$ is true');
    expect(out).toBe('the cost was \\$5 to \\$10 and $x = 5$ is true');
  });

  // #1385: remark-math pairs two `$` anywhere in the same paragraph, so a soft
  // line break between two amounts is still one math span to the renderer.
  describe('soft line breaks (#1385)', () => {
    it('escapes a pair split across a soft line break', () => {
      const input = 'the plan is $990/mo.\nand comes with a $1,500 freebie';
      expect(escapeCurrencyDollars(input)).toBe(
        'the plan is \\$990/mo.\nand comes with a \\$1,500 freebie',
      );
    });

    // Every single dollar that is not inline math is escaped, whatever the
    // block structure; an escaped `$` renders the same as a lone one.
    it('escapes amounts separated by a blank line', () => {
      const input = 'the plan is $990/mo.\n\nand comes with a $1,500 freebie';
      expect(escapeCurrencyDollars(input)).toBe('the plan is \\$990/mo.\n\nand comes with a \\$1,500 freebie');
    });

    it('escapes amounts separated by a whitespace-only line', () => {
      const input = 'the plan is $990/mo.\n  \nand comes with a $1,500 freebie';
      expect(escapeCurrencyDollars(input)).toBe('the plan is \\$990/mo.\n  \nand comes with a \\$1,500 freebie');
    });

    // remark-math pairs across any number of soft breaks in one paragraph.
    it('spans more than one soft line break, as the parser does', () => {
      const input = 'costs $5\nper seat\nplus $10 setup';
      expect(escapeCurrencyDollars(input)).toBe('costs \\$5\nper seat\nplus \\$10 setup');
      expect(mathNodes(escapeCurrencyDollars(input))).toEqual([]);
    });

    it('leaves inline math unchanged', () => {
      expect(escapeCurrencyDollars('we have $x = 5$ as a fact')).toBe('we have $x = 5$ as a fact');
    });

    it('leaves a soft-line-break pair inside a fenced code block alone', () => {
      const input = "```sh\necho $1\necho $2\n```";
      expect(escapeCurrencyDollars(input)).toBe(input);
    });
  });

  it('returns empty string unchanged', () => {
    expect(escapeCurrencyDollars('')).toBe('');
  });

  it('returns plain text without dollar signs unchanged', () => {
    expect(escapeCurrencyDollars('no money here')).toBe('no money here');
  });

  it('escapes a lone unpaired $, which renders the same', () => {
    expect(escapeCurrencyDollars('the price is $5')).toBe('the price is \\$5');
  });

  // #1373: a backslash is literal inside code, so escaping there is visible on
  // screen and travels with any copy, breaking the copied command.
  describe('code is exempt (#1373)', () => {
    const identity = (label: string, input: string) => {
      it(label, () => {
        expect(escapeCurrencyDollars(input)).toBe(input);
      });
    };

    identity('fenced code', "```sh\nawk '{print $1, $2}'\n```");
    identity('inline code span', "run `awk '{print $1, $2}'` now");
    identity('fence inside a blockquote', "> ```sh\n> jq '.a[$1] + $2'\n> ```");
    identity('nested fence', "````md\n```sh\nawk '{print $1, $2}'\n```\n````");
    identity('indented code', "    awk '{print $1, $2}'");

    it('escapes prose but not the fence between it', () => {
      const input = 'prose $7 to $40 then\n```sh\necho $1 $2\n```\nand $3 to $50';
      expect(escapeCurrencyDollars(input)).toBe(
        'prose \\$7 to \\$40 then\n```sh\necho $1 $2\n```\nand \\$3 to \\$50',
      );
    });

    it('escapes around an inline span on the same line', () => {
      expect(escapeCurrencyDollars('paid $5 to $10 running `echo $1 $2` daily')).toBe(
        'paid \\$5 to \\$10 running `echo $1 $2` daily',
      );
    });
  });

  // The escape runs on the source, before the document is parsed, so inline
  // markup spanning a currency pair still renders. Reverting `inlineMath`
  // nodes after the fact would flatten this to literal asterisks.
  it('preserves markdown that crosses the currency span', () => {
    expect(escapeCurrencyDollars('grew from $7M to **$40M** total')).toBe(
      'grew from \\$7M to **\\$40M** total',
    );
  });

  // #1385 follow-up: the rule is pandoc's. A single-dollar span is math only
  // when the opening `$` is followed by a non-space and the closing `$` is
  // preceded by a non-space and not followed by a digit. Asserted against the
  // parser the transcript uses, so this checks what renders, not the string.
  describe('pandoc inline-math rule (#1385)', () => {
    const table: Array<[string, Array<[string, string]>]> = [
      ['costs $5 and $10', []],
      ['$5-$10 per seat', []],
      ['$5k up front and $10/mo after', []],
      ['$10/mo or $100/yr', []],
      ['$146/mo ($1,760/yr)', []],
      ['$HOME and $PATH', []],
      ['$990/mo ... $Pro tier', []],
      ['$12 ... $ 15', []],
      ['$500 for the $ sign itself', []],
      ['It is $990/mo.\nThe timeline is the design,\nand the $1,500 freebie.', []],
      ['- costs $5\n- and $10', []],
      ['$x^2$', [['inlineMath', 'x^2']]],
      ['$a+b$ and $c$', [['inlineMath', 'a+b'], ['inlineMath', 'c']]],
      ['costs $5 and $10, while $x = 5$ holds', [['inlineMath', 'x = 5']]],
      ['$5 and $x$', [['inlineMath', 'x']]],
      ['the $n$th term', [['inlineMath', 'n']]],
      ['inline $$5x + 1$$ display', [['inlineMath', '5x + 1']]],
      // Review V3-06: the parser does not pair across list items, table cells
      // or a CRLF blank line, so the scanner must not either.
      ['- $5\n- **$x$2**', []],
      ['| a | b |\n| --- | --- |\n| $5 | **$x$2** |', []],
      ['cost $5\r\n\r\n**$x$2**', []],
      ['cost $5\r\nthen $x$ holds', [['inlineMath', 'x']]],
    ];
    for (const [input, expected] of table) {
      it(JSON.stringify(input), () => {
        expect(mathNodes(escapeCurrencyDollars(input))).toEqual(expected);
      });
    }

    it('amounts still read as dollar amounts after escaping', () => {
      expect(escapeCurrencyDollars('costs $5 and $10')).toMatch(/^costs \\?\$5 and \\?\$10$/);
    });
  });

  // Review V3-06: whatever the scanner leaves, the parser must only find
  // inline math that satisfies the rule. Every pair of fragments, joined by
  // each block or line boundary, through the scanner and the real parser.
  describe('differential check against the parser (#1385)', () => {
    const gfmMathProcessor = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
    const fragments = [
      'costs $5', '$10/mo', '$HOME', '$x^2$', '$a+b$ and $c$', '**$x$2**', '$5-$10', '$ 15', '\\$5', '$$y$$', '`$1 $2`',
    ];
    const joins = [' ', '\n', '\n\n', '\r\n', '\r\n\r\n', '\n- ', ' | '];
    const inputs: string[] = [];
    for (const a of fragments) for (const join of joins) for (const b of fragments) {
      inputs.push(join === ' | ' ? `| ${a} | ${b} |\n| --- | --- |\n| ${b} | ${a} |` : join === '\n- ' ? `- ${a}${join}${b}` : `${a}${join}${b}`);
    }

    it(`every inline math node follows the rule (${inputs.length} inputs)`, () => {
      const violations: string[] = [];
      for (const input of inputs) {
        const escaped = escapeCurrencyDollars(input);
        const walk = (node: any): void => {
          if (node.type === 'inlineMath' && node.position) {
            const start = node.position.start.offset;
            const end = node.position.end.offset;
            const single = escaped[start + 1] !== '$';
            if (single) {
              const ok = !/\s/.test(escaped[start + 1]) && !/\s/.test(escaped[end - 2]) && !/\d/.test(escaped[end] ?? '');
              if (!ok) violations.push(`${JSON.stringify(input)} -> ${JSON.stringify(escaped.slice(start, end + 1))}`);
            }
          }
          for (const child of node.children ?? []) walk(child);
        };
        walk(gfmMathProcessor.runSync(gfmMathProcessor.parse(escaped)));
      }
      expect(violations).toEqual([]);
    });
  });

  it('runs in linear time on many unmatched dollar runs', () => {
    // Runs of distinct lengths never pair, so a scan that searched forward for
    // each opener's partner was quadratic in the input length.
    let input = '';
    for (let length = 1; length <= 1500; length++) input += '$'.repeat(length) + 'x';
    const started = performance.now();
    escapeCurrencyDollars(input);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
