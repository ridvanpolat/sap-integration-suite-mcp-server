/**
 * src/core/line-diff.ts
 *
 * Which lines differ between two texts, as people read it in a review: lines that go, lines that are new, and a few
 * around them (docs/adr/0023, section 5). The texts can be anything, so the work is limited. Beyond the limit
 * everything between the first and the last difference counts as replaced, which is right as well, only longer.
 *
 * E. W. Myers, An O(ND) Difference Algorithm and Its Variations, http://www.xmailserver.org/diff2.pdf
 */

/** Lines around a change. */
const CONTEXT = 3;
/** Of the search. It takes time for each step, and memory for each of its up to about 2,200 rounds. */
const MAX_STEPS = 2_500_000;

/** A line that stays, goes or comes. */
export type LineKind = " " | "-" | "+";

/** A line of one text or of both. `at` is its index: in the new text for `+`, else in the old one. */
interface Step {
  readonly kind: LineKind;
  readonly at: number;
}

/** The end of the furthest path on each diagonal, for each number of changes. Undefined beyond the limit. */
function pathsOf(before: readonly number[], after: readonly number[]): Int32Array[] | undefined {
  const [n, m] = [before.length, after.length];
  const paths: Int32Array[] = [];
  let taken = 0;
  for (let changes = 0; changes <= n + m; changes++) {
    const last = paths.at(-1);
    // One more on each side, so that no diagonal lacks a neighbour. Index 0 is diagonal -changes - 1.
    const ends = new Int32Array(2 * changes + 3).fill(-1);
    const endOf = (diagonal: number) => last?.[diagonal + changes] ?? -1;
    for (let diagonal = -changes; diagonal <= changes; diagonal += 2) {
      const [down, right] = [endOf(diagonal + 1), endOf(diagonal - 1) + 1];
      let x = changes === 0 ? 0 : diagonal === -changes || (diagonal !== changes && right <= down) ? down : right;
      let y = x - diagonal;
      while (x < n && y < m && before[x] === after[y]) {
        x++;
        y++;
        taken++;
      }
      ends[diagonal + changes + 1] = x;
      if (x >= n && y >= m) return [...paths, ends];
    }
    taken += changes;
    if (taken > MAX_STEPS) return undefined;
    paths.push(ends);
  }
  return undefined;
}

/** The way to the last of these ends, walked back from there. Within a change, the lines that go come first. */
function stepsOf(paths: readonly Int32Array[], n: number, m: number): Step[] {
  const steps: Step[] = [];
  let [x, y] = [n, m];
  for (let changes = paths.length - 1; changes > 0; changes--) {
    const last = paths[changes - 1] ?? new Int32Array(0);
    const endOf = (diagonal: number) => last[diagonal + changes] ?? -1;
    const diagonal = x - y;
    const [down, right] = [endOf(diagonal + 1), endOf(diagonal - 1) + 1];
    const isNew = diagonal === -changes || (diagonal !== changes && right <= down);
    const start = isNew ? down : right;
    while (x > start) steps.push({ kind: " ", at: (y--, --x) });
    steps.push(isNew ? { kind: "+", at: --y } : { kind: "-", at: --x });
  }
  while (x > 0) steps.push({ kind: " ", at: --x });
  return steps.reverse();
}

const range = (length: number, step: (index: number) => Step) => Array.from({ length }, (_, index) => step(index));

function allSteps(before: readonly string[], after: readonly string[]): Step[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let same = 0;
  const isSame = () =>
    same < before.length - start && same < after.length - start && before.at(-1 - same) === after.at(-1 - same);
  while (isSame()) same++;

  // Comparing numbers is fast, however long the lines are.
  const numbers = new Map<string, number>();
  const numbered = (lines: readonly string[]) =>
    lines.slice(start, lines.length - same).map((line) => {
      const number = numbers.get(line) ?? numbers.size;
      numbers.set(line, number);
      return number;
    });
  const [old, now] = [numbered(before), numbered(after)];
  const paths = pathsOf(old, now);
  const middle = paths
    ? stepsOf(paths, old.length, now.length)
    : [...range(old.length, (at) => ({ kind: "-", at })), ...range(now.length, (at) => ({ kind: "+", at }))];
  return [
    ...range(start, (at) => ({ kind: " ", at })),
    ...middle.map(({ kind, at }) => ({ kind, at: at + start })),
    ...range(same, (at) => ({ kind: " ", at: before.length - same + at })),
  ];
}

/** Where a group starts, and how many lines it has. One without lines has only the line before it. */
const place = (from: number, to: number) => `${to === from ? from - 1 : from},${to - from}`;

/**
 * The differences in the form of `diff -u`: ` ` before a line that stays, `-` before one that goes, `+` before a new
 * one, and before each group where it is. `show` gives the text of a line, from the old text or the new one.
 */
export function lineDiff(
  before: readonly string[],
  after: readonly string[],
  show: (kind: LineKind, at: number) => string = (kind, at) => (kind === "+" ? after : before)[at] ?? "",
): string[] {
  const steps = allSteps(before, after);
  const isNear = new Uint8Array(steps.length);
  for (const [index, { kind }] of steps.entries()) {
    if (kind !== " ") isNear.fill(1, Math.max(0, index - CONTEXT), index + CONTEXT + 1);
  }
  const out: string[] = [];
  let [oldLine, newLine] = [1, 1];
  for (let index = 0; index < steps.length;) {
    if (!isNear[index]) {
      oldLine++;
      newLine++;
      index++;
      continue;
    }
    const head = out.push("") - 1;
    const [oldFrom, newFrom] = [oldLine, newLine];
    for (let step = steps[index]; step && isNear[index]; step = steps[++index]) {
      out.push(`${step.kind}${show(step.kind, step.at)}`);
      if (step.kind !== "+") oldLine++;
      if (step.kind !== "-") newLine++;
    }
    out[head] = `@@ -${place(oldFrom, oldLine)} +${place(newFrom, newLine)} @@`;
  }
  return out;
}
