/** Measuring a line of text and choosing where it may break — shared by plain labels
 * (model/doc.ts) and ones with Markdown in them (model/richtext.ts), so both wrap alike. */

let measureCtx: CanvasRenderingContext2D | null = null;

export const LABEL_FONT = 'system-ui, sans-serif';
export const CODE_FONT = 'ui-monospace, Consolas, Menlo, monospace';

/** Width of a single line of text in px. Falls back to a character-count estimate when there's
 * no canvas 2D context to measure with (node, i.e. the test suites). */
export function textWidth(line: string, px: number, bold = false, family = LABEL_FONT): number {
  if (!measureCtx && typeof document !== 'undefined') {
    measureCtx = document.createElement('canvas').getContext('2d');
  }
  if (!measureCtx) return line.length * px;
  measureCtx.font = `${bold ? 'bold ' : ''}${px}px ${family}`;
  return measureCtx.measureText(line).width;
}

/** Characters that may not open a wrapped line (Japanese 禁則処理: closing brackets, sentence
 * punctuation, small kana and the prolonged-sound mark), and those that may not end one. A
 * break next to these is pushed one character along so the punctuation stays with the text it
 * belongs to instead of being stranded at a line edge. */
const NO_LINE_START = new Set(
  Array.from('、。，．,.!?！？：；:;）)]｝}」』】〕〉》”’ーぁぃぅぇぉっゃゅょァィゥェォッャュョヶ々〜～'),
);
const NO_LINE_END = new Set(Array.from('（([｛{「『【〔〈《“‘'));
/** Scripts written without spaces, so a line may break between any two of their characters. */
const BREAKABLE_SCRIPT = /[　-ヿ㐀-䶿一-鿿豈-﫿＀-￯]/;

/** Whether a wrapped line may break between these two adjacent characters. */
function canBreakBetween(prev: string, next: string): boolean {
  if (next === ' ' || next === '\t') return false; // trailing space rides along with its word
  if (NO_LINE_START.has(next) || NO_LINE_END.has(prev)) return false;
  if (prev === ' ' || prev === '\t') return true;
  return BREAKABLE_SCRIPT.test(prev) || BREAKABLE_SCRIPT.test(next);
}

/** `text` as lines no wider than `maxWidth`, its own newlines kept. */
export function wrapText(text: string, maxWidth: number, px: number): string[] {
  return text
    .split('\n')
    .flatMap((line) =>
      wrapRanges(line, maxWidth, (a, b) => textWidth(line.slice(a, b), px)).map(([a, b]) => line.slice(a, b)),
    );
}

/** `line` packed greedily into stretches no wider than `maxWidth`, as [start, end) offsets into
 * it — offsets rather than strings so a caller can map each stretch back onto its styling.
 * `widthOf` measures one stretch. See `wrapLabel` for the rules.
 *
 * Latin words (with their trailing spaces) stay whole; space-less scripts come apart per
 * character. Always returns at least one range, empty for a blank line. */
export function wrapRanges(
  line: string,
  maxWidth: number,
  widthOf: (start: number, end: number) => number,
): Array<[number, number]> {
  if (!(maxWidth > 0) || widthOf(0, line.length) <= maxWidth) return [[0, line.length]];
  const trimEnd = (a: number, b: number) => {
    while (b > a && /\s/.test(line[b - 1])) b--;
    return b;
  };
  const fits = (a: number, b: number) => widthOf(a, b) <= maxWidth;

  const tokens: Array<[number, number]> = [];
  let tokStart = 0;
  let at = 0;
  for (const ch of line) {
    if (at > tokStart && canBreakBetween(line[at - 1], ch)) {
      tokens.push([tokStart, at]);
      tokStart = at;
    }
    at += ch.length;
  }
  if (at > tokStart) tokens.push([tokStart, at]);

  // A break landing on nothing but the whitespace it broke at contributes no line at all,
  // rather than a blank one that would throw off both the line count and where the label
  // centres.
  const out: Array<[number, number]> = [];
  const push = (a: number, b: number) => {
    const e = trimEnd(a, b);
    if (e > a) out.push([a, e]);
  };
  // The line being packed is always [start, end): tokens are contiguous.
  let start = 0;
  let end = 0;
  for (const [a, b] of tokens) {
    if (end > start && !fits(start, trimEnd(start, b))) {
      push(start, end);
      start = a;
      end = a;
    }
    if (end > start || fits(a, trimEnd(a, b))) {
      end = b;
      continue;
    }
    // Unbreakable and still too wide: cut it character by character, keeping the tail to carry
    // on packing with.
    for (const ch of line.slice(a, b)) {
      if (end > start && !fits(start, end + ch.length)) {
        // Cutting mid-token still respects the one rule a break can't ignore: a character that
        // may not open a line takes the one before it down with it.
        const carry = NO_LINE_START.has(ch) && end - start > 1 && fits(end - 1, end + ch.length);
        const cut = carry ? end - 1 : end;
        push(start, cut);
        start = cut;
      }
      end += ch.length;
    }
  }
  push(start, end);
  return out.length ? out : [[0, 0]];
}
