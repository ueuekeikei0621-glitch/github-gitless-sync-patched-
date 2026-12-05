import { differOnlyByFormatting } from "./utils";

/**
 * The outcome of merging two versions of a note.
 */
export interface MergeResult {
  text: string;
  // False if a part changed on both sides in different ways: both versions
  // of that part are then in the text, one after the other.
  clean: boolean;
}

// Beyond this many cells of the table that finds the longest common
// subsequence, a changed region counts as changed as a whole. 2000 lines
// changed on both sides of a note, or 2000 characters within a paragraph.
const MAX_CELLS = 4_000_000;

/**
 * Pairs of positions of equal tokens in a and b, in order: a longest common
 * subsequence, after the common start and end.
 */
function matches(a: number[], b: number[]): [number, number][] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const pairs: [number, number][] = [];
  for (let i = 0; i < start; i++) {
    pairs.push([i, i]);
  }
  const n = endA - start;
  const m = endB - start;
  if (n > 0 && m > 0 && n * m <= MAX_CELLS) {
    // table[i * w + j]: length of the longest common subsequence of the
    // middle parts of a and b from i and j on. No length can exceed 2000.
    const w = m + 1;
    const table = new Uint16Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * w + j] =
          a[start + i] === b[start + j]
            ? table[(i + 1) * w + j + 1] + 1
            : Math.max(table[(i + 1) * w + j], table[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) {
        pairs.push([start + i, start + j]);
        i++;
        j++;
      } else if (table[(i + 1) * w + j] >= table[i * w + j + 1]) {
        i++;
      } else {
        j++;
      }
    }
  }
  for (let k = 0; k < a.length - endA; k++) {
    pairs.push([endA + k, endB + k]);
  }
  return pairs;
}

/**
 * For each token of base, the position of the token of other it matches, or
 * -1.
 */
function matchMap(base: number[], other: number[]): Int32Array {
  const map = new Int32Array(base.length).fill(-1);
  for (const [i, j] of matches(base, other)) {
    map[i] = j;
  }
  return map;
}

function same(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((token, i) => token === b[i]);
}

/**
 * Three-way merge of token lists, like diff3: what changed on one side only
 * is taken from that side, the same change on both sides once, and a part
 * that changed on both sides in different ways goes to resolve.
 */
function merge3Tokens(
  base: number[],
  ours: number[],
  theirs: number[],
  resolve: (
    base: number[],
    ours: number[],
    theirs: number[],
  ) => number[] | null,
): number[] | null {
  const inOurs = matchMap(base, ours);
  const inTheirs = matchMap(base, theirs);
  const out: number[] = [];
  let o = 0;
  let a = 0;
  let b = 0;
  for (;;) {
    // Unchanged on both sides
    while (o < base.length && inOurs[o] === a && inTheirs[o] === b) {
      out.push(base[o]);
      o++;
      a++;
      b++;
    }
    if (o >= base.length && a >= ours.length && b >= theirs.length) {
      return out;
    }
    // A changed region ends where both sides have a token of base again
    let k = o;
    while (k < base.length && (inOurs[k] < 0 || inTheirs[k] < 0)) {
      k++;
    }
    const endA = k < base.length ? inOurs[k] : ours.length;
    const endB = k < base.length ? inTheirs[k] : theirs.length;
    const baseChunk = base.slice(o, k);
    const oursChunk = ours.slice(a, endA);
    const theirsChunk = theirs.slice(b, endB);
    if (same(oursChunk, baseChunk) || same(oursChunk, theirsChunk)) {
      out.push(...theirsChunk);
    } else if (same(theirsChunk, baseChunk)) {
      out.push(...oursChunk);
    } else {
      const resolved = resolve(baseChunk, oursChunk, theirsChunk);
      if (resolved === null) {
        return null;
      }
      out.push(...resolved);
    }
    o = k;
    a = endA;
    b = endB;
  }
}

/**
 * Turns strings into lists of numbers, the same number for the same string.
 */
class Tokens {
  private ids = new Map<string, number>();
  private strings: string[] = [];

  encode(parts: string[]): number[] {
    return parts.map((part) => {
      let id = this.ids.get(part);
      if (id === undefined) {
        id = this.strings.length;
        this.ids.set(part, id);
        this.strings.push(part);
      }
      return id;
    });
  }

  decode(ids: number[]): string[] {
    return ids.map((id) => this.strings[id]);
  }
}

/**
 * Merges two versions of a text character by character, or returns null if
 * they changed the same characters.
 */
function mergeCharacters(
  base: string,
  ours: string,
  theirs: string,
): string | null {
  const tokens = new Tokens();
  const merged = merge3Tokens(
    tokens.encode(Array.from(base)),
    tokens.encode(Array.from(ours)),
    tokens.encode(Array.from(theirs)),
    () => null,
  );
  return merged === null ? null : tokens.decode(merged).join("");
}

/**
 * Merges the version of a note edited on this device with the version on
 * GitHub, given the version both started from.
 *
 * Lines changed on one side only are taken from that side. Where both sides
 * changed the same lines, a side that only reformatted them (a table
 * Obsidian realigned, spaces at the end of lines) gives way to the other;
 * otherwise the lines are merged character by character, which keeps two
 * edits to different places of the same paragraph. Only edits to the very
 * same characters are left: then both versions of those lines are kept, the
 * one on GitHub first, and the result isn't clean. Nothing typed on either
 * side is ever lost.
 *
 * @param base The version both sides started from, null if unknown: then the
 * lines both versions have are taken for it
 * @param ours The version on this device
 * @param theirs The version on GitHub
 */
export function mergeTexts(
  base: string | null,
  ours: string,
  theirs: string,
): MergeResult {
  const tokens = new Tokens();
  const oursLines = tokens.encode(ours.split("\n"));
  const theirsLines = tokens.encode(theirs.split("\n"));
  const baseLines =
    base !== null
      ? tokens.encode(base.split("\n"))
      : matches(oursLines, theirsLines).map(([i]) => oursLines[i]);
  let clean = true;
  const merged = merge3Tokens(
    baseLines,
    oursLines,
    theirsLines,
    (baseChunk, oursChunk, theirsChunk) => {
      const [b, o, t] = [baseChunk, oursChunk, theirsChunk].map((chunk) =>
        tokens.decode(chunk).join("\n"),
      );
      if (differOnlyByFormatting(b, o)) {
        return theirsChunk;
      }
      if (differOnlyByFormatting(b, t)) {
        return oursChunk;
      }
      const characters = mergeCharacters(b, o, t);
      if (characters !== null) {
        return tokens.encode(characters.split("\n"));
      }
      clean = false;
      return [...theirsChunk, ...oursChunk];
    },
  ) as number[];
  return { text: tokens.decode(merged).join("\n"), clean };
}
