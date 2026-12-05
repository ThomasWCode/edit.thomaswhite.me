// What a new version (data-draft="replace") changes, word by word, compared
// with the live element straight before it.
//
// The comparison is the site's own (initialiseDraftChanges() in its
// JS/script.js), so the editor's preview and new.thomaswhite.me mark the same
// words: a word is a run of non-space characters within one text node, and the
// two elements' words are lined up by their longest common subsequence. Change
// both together.
//
// The site wraps the words in <ins> and <del>. The editor's frame is read back
// into the page's source, so nothing may be added to it: preview.js paints the
// ranges found here with the CSS Custom Highlight API instead. This module has
// no DOM access. An element is given as the text of each of its text nodes, in
// document order, and a range names its text node by that index.

// Past this many pairs of words the comparison would hold up the page: nothing
// is marked.
export const WORD_PAIRS_LIMIT = 4_000_000;

// Each word of an element's text, with the text node and offsets it is at.
export function wordsOf(texts) {
  const words = [];
  texts.forEach((text, node) => {
    for (const match of text.matchAll(/\S+/g)) {
      words.push({ text: match[0], node, start: match.index, end: match.index + match[0].length });
    }
  });
  return words;
}

// The runs of words that differ, in order: each has the live words dropped and
// the draft words added.
export function changesBetween(live, draft) {
  // Each distinct word as a number, so that the pairs below compare numbers:
  // comparing the words' text there, millions of times, is what would hold up
  // typing (the editor compares again at each keystroke; the site only once).
  const numbers = new Map();
  const numbered = (words) =>
    Int32Array.from(words, (word) => {
      if (!numbers.has(word.text)) numbers.set(word.text, numbers.size);
      return numbers.get(word.text);
    });
  const liveWords = numbered(live);
  const draftWords = numbered(draft);

  // shared[i][j]: how many words live from i on and draft from j on have in
  // common, in order (the longest common subsequence).
  const shared = Array.from({ length: live.length + 1 }, () => new Uint16Array(draft.length + 1));
  for (let i = live.length - 1; i >= 0; i -= 1) {
    const row = shared[i];
    const below = shared[i + 1];
    const word = liveWords[i];
    for (let j = draft.length - 1; j >= 0; j -= 1) {
      row[j] = word === draftWords[j] ? below[j + 1] + 1 : Math.max(below[j], row[j + 1]);
    }
  }

  const changes = [];
  let change = null;
  let i = 0;
  let j = 0;
  while (i < live.length || j < draft.length) {
    if (i < live.length && j < draft.length && liveWords[i] === draftWords[j]) {
      change = null;
      i += 1;
      j += 1;
      continue;
    }
    if (!change) {
      change = { removed: [], added: [] };
      changes.push(change);
    }
    if (j < draft.length && (i === live.length || shared[i][j + 1] >= shared[i + 1][j])) {
      change.added.push(draft[j]);
      j += 1;
    } else {
      change.removed.push(live[i]);
      i += 1;
    }
  }
  return changes;
}

// One range for each text node a run's words are in, from the first of them to
// the last, so the spaces between two marked words are marked with them.
function rangesOf(words) {
  const ranges = [];
  for (const word of words) {
    const last = ranges[ranges.length - 1];
    if (last && last.node === word.node) last.end = word.end;
    else ranges.push({ node: word.node, start: word.start, end: word.end });
  }
  return ranges;
}

// { dropped, added }: the ranges of the live element's text the new version
// drops, and the ranges of the new version's text it adds, each as
// { node, start, end } in document order.
export function draftChanges(liveTexts, draftTexts) {
  const live = wordsOf(liveTexts);
  const draft = wordsOf(draftTexts);
  const dropped = [];
  const added = [];
  if (live.length * draft.length > WORD_PAIRS_LIMIT) return { dropped, added };
  for (const change of changesBetween(live, draft)) {
    dropped.push(...rangesOf(change.removed));
    added.push(...rangesOf(change.added));
  }
  return { dropped, added };
}
