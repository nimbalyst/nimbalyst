/**
 * `remark-math` for the agent transcript, with a stricter single-dollar
 * inline rule so prices and shell variables stay text (#1385, #462).
 *
 * A `$...$` span is inline math only when the opening `$` is followed by a
 * non-whitespace character and the closing `$` is preceded by a
 * non-whitespace character and not followed by a digit. When the first
 * single `$` closer fails that test the whole span fails and the opening `$`
 * is literal text; scanning does not continue to a later closer, so in
 * `$5 and $x$` only `x` is math. Double-dollar inline math and `$$` display
 * blocks keep the stock behaviour.
 *
 * The rule is applied in the tokenizer, where micromark decides pairing, so
 * code spans, autolinks, HTML, list items and table cells are already
 * separated by the real parser and the source text is never rewritten.
 *
 * This plugin runs stock `remark-math` (tree building and serialisation
 * unchanged) and then swaps the text construct it registered for one whose
 * tokenizer is a copy of `micromark-extension-math`'s `math-text` with the
 * rule added. The stock `resolve` and `previous` are reused as is.
 */

import remarkMath from 'remark-math';

// Character codes as micromark reports them. Negative codes are line endings,
// tabs and virtual spaces; `null` is the end of input.
type Code = number | null;
const DOLLAR = 36;
const SPACE = 32;
const DIGIT_0 = 48;
const DIGIT_9 = 57;

interface Token {
  type: string;
}
interface Effects {
  enter(type: string): Token;
  exit(type: string): Token;
  consume(code: Code): void;
}
type State = (code: Code) => State | undefined;
type Tokenizer = (effects: Effects, ok: State, nok: State) => State;
interface Construct {
  tokenize: Tokenizer;
  [key: string]: unknown;
}
interface MicromarkExtension {
  text?: Record<number, Construct>;
  [key: string]: unknown;
}

type RemarkMathOptions = Parameters<typeof remarkMath>[0];

function isLineEnding(code: Code): boolean {
  return code !== null && code < -2;
}

function isWhitespace(code: Code): boolean {
  // Negative codes are the parser's line endings and virtual spaces. Any
  // other code is tested as the rule is stated, so a non-breaking space, a
  // thin space or a vertical tab next to a `$` counts as whitespace (#1385).
  return code === null || code < 0 || code === SPACE || /\s/.test(String.fromCodePoint(code));
}

function isDigit(code: Code): boolean {
  return code !== null && code >= DIGIT_0 && code <= DIGIT_9;
}

function createTokenizer(single: boolean): Tokenizer {
  return function tokenizeTranscriptMathText(effects, ok, nok) {
    let sizeOpen = 0;
    let size = 0;
    let token: Token | undefined;
    // Last code consumed inside the span, and the one before the candidate
    // closing sequence, for the "closer preceded by non-whitespace" test.
    let last: Code = null;
    let beforeClose: Code = null;

    return start;

    function start(code: Code): State | undefined {
      effects.enter('mathText');
      effects.enter('mathTextSequence');
      return sequenceOpen(code);
    }

    function sequenceOpen(code: Code): State | undefined {
      if (code === DOLLAR) {
        effects.consume(code);
        sizeOpen++;
        return sequenceOpen;
      }
      if (sizeOpen < 2 && !single) return nok(code);
      // #1385: a single `$` must be followed by non-whitespace to open.
      if (sizeOpen === 1 && isWhitespace(code)) return nok(code);
      effects.exit('mathTextSequence');
      return between(code);
    }

    function between(code: Code): State | undefined {
      if (code === null) return nok(code);
      if (code === DOLLAR) {
        beforeClose = last;
        token = effects.enter('mathTextSequence');
        size = 0;
        return sequenceClose(code);
      }
      if (code === SPACE) {
        effects.enter('space');
        effects.consume(code);
        effects.exit('space');
        last = code;
        return between;
      }
      if (isLineEnding(code)) {
        effects.enter('lineEnding');
        effects.consume(code);
        effects.exit('lineEnding');
        last = code;
        return between;
      }
      effects.enter('mathTextData');
      return data(code);
    }

    function data(code: Code): State | undefined {
      if (code === null || code === SPACE || code === DOLLAR || isLineEnding(code)) {
        effects.exit('mathTextData');
        return between(code);
      }
      effects.consume(code);
      last = code;
      return data;
    }

    function sequenceClose(code: Code): State | undefined {
      if (code === DOLLAR) {
        effects.consume(code);
        last = code;
        size++;
        return sequenceClose;
      }
      if (size === sizeOpen) {
        // #1385: a single `$` closes only when preceded by non-whitespace and
        // not followed by a digit. Otherwise the whole span fails.
        if (sizeOpen === 1 && (isWhitespace(beforeClose) || isDigit(code))) return nok(code);
        effects.exit('mathTextSequence');
        effects.exit('mathText');
        return ok(code);
      }
      // A sequence of another length is data, as in the stock construct.
      token!.type = 'mathTextData';
      return data(code);
    }
  };
}

// The unified processor; only `data()` is used, and `remark-math` has just
// created `micromarkExtensions` on it.
interface ProcessorLike {
  data(): unknown;
}

export function remarkTranscriptMath(this: ProcessorLike, options?: RemarkMathOptions): undefined {
  remarkMath.call(this, options);
  const data = this.data() as { micromarkExtensions: MicromarkExtension[] };
  const extensions = data.micromarkExtensions;
  const index = extensions.length - 1;
  const stock = extensions[index];
  const stockText = stock.text?.[DOLLAR];
  if (!stockText) return undefined;
  const single = options?.singleDollarTextMath ?? true;
  extensions[index] = {
    ...stock,
    text: { ...stock.text, [DOLLAR]: { ...stockText, tokenize: createTokenizer(single) } },
  };
  return undefined;
}
