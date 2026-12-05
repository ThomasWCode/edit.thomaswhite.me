import assert from "node:assert/strict";
import { test } from "node:test";
import { changesBetween, draftChanges, WORD_PAIRS_LIMIT, wordsOf } from "../../src/draft-changes.js";

// The text each range covers, so a test reads as the words marked.
const marked = (texts, ranges) => ranges.map((range) => texts[range.node].slice(range.start, range.end));
const compare = (live, draft) => {
  const { dropped, added } = draftChanges(live, draft);
  return { dropped: marked(live, dropped), added: marked(draft, added) };
};

test("wordsOf gives each run of non-space characters with its text node and offsets", () => {
  assert.deepEqual(wordsOf(["  Pick one,\n  then ", "go"]), [
    { text: "Pick", node: 0, start: 2, end: 6 },
    { text: "one,", node: 0, start: 7, end: 11 },
    { text: "then", node: 0, start: 14, end: 18 },
    { text: "go", node: 1, start: 0, end: 2 },
  ]);
  // A non-breaking space parts words, as it does on the site.
  assert.deepEqual(wordsOf(["a b"]).map((word) => word.text), ["a", "b"]);
  assert.deepEqual(wordsOf(["", " \n\t"]), []);
});

test("a changed word is dropped from the live text and added in the new version", () => {
  assert.deepEqual(compare(["Pick whatever sounds a bit interesting."], ["Pick whichever sounds a bit interesting."]), {
    dropped: ["whatever"],
    added: ["whichever"],
  });
});

test("words added at the end, and nothing dropped", () => {
  assert.deepEqual(compare(["Pick whatever sounds a bit interesting."], ["Pick whatever sounds a bit interesting. Really."]), {
    dropped: [],
    added: ["Really."],
  });
});

test("words next to each other are one range, with the spaces between them", () => {
  assert.deepEqual(compare(["I build\n      small apps for Android."], ["I build things for Android. And the web."]), {
    dropped: ["small apps"],
    added: ["things", "And the web."],
  });
  // A word is compared with its punctuation: "Android." is not "Android".
  assert.deepEqual(compare(["for Android."], ["for Android and more."]), { dropped: ["Android."], added: ["Android and more."] });
  const { dropped } = draftChanges(["I build\n      small apps too."], ["I build too."]);
  assert.deepEqual(dropped, [{ node: 0, start: 14, end: 24 }]);
});

test("a run of changed words across text nodes is a range in each", () => {
  // <p>See <a>the long list</a> of apps.</p> against <p>See <a>my short list</a> and more.</p>
  const live = ["See ", "the long list", " of apps."];
  const draft = ["See ", "my short list", " and more."];
  assert.deepEqual(compare(live, draft), { dropped: ["the long", "of apps."], added: ["my short", "and more."] });
  assert.deepEqual(draftChanges(live, draft).added, [
    { node: 1, start: 0, end: 8 },
    { node: 2, start: 1, end: 10 },
  ]);
  // One run through three text nodes.
  assert.deepEqual(compare(["a ", "b", " c d"], ["a ", "x", " y d"]), { dropped: ["b", "c"], added: ["x", "y"] });
});

test("words are compared whole, whichever text node they are in", () => {
  // The same words with a link moved are no change; a word split by a tag is two words.
  assert.deepEqual(compare(["See the list."], ["See ", "the", " list."]), { dropped: [], added: [] });
  assert.deepEqual(compare(["thirty"], ["thir", "ty"]), { dropped: ["thirty"], added: ["thir", "ty"] });
  // Spacing and line wraps alone are no change.
  assert.deepEqual(compare(["a  b\n c"], [" a b c "]), { dropped: [], added: [] });
});

test("an emptied or wholly new text is marked whole", () => {
  assert.deepEqual(compare(["all of it"], [""]), { dropped: ["all of it"], added: [] });
  assert.deepEqual(compare([], ["all of ", "it"]), { dropped: [], added: ["all of", "it"] });
  assert.deepEqual(compare([], []), { dropped: [], added: [] });
});

test("the words kept are a longest common subsequence, with the site's choice between equal ones", () => {
  const words = (text) => wordsOf([text]);
  const runs = (live, draft) =>
    changesBetween(words(live), words(draft)).map((change) => [change.removed.map((word) => word.text).join(" "), change.added.map((word) => word.text).join(" ")]);
  // A repeated word: the later "the" is the one kept.
  assert.deepEqual(runs("the cat the dog", "a cat the dog"), [["the", "a"]]);
  // Two alignments keep one word each: the draft's word is added first.
  assert.deepEqual(runs("a b", "b a"), [["", "b"], ["b", ""]]);
  // Within a run the order of the two versions' words is not kept, only which are dropped and added.
  assert.deepEqual(runs("one two three four", "one 2 3 four"), [["two three", "2 3"]]);
  assert.deepEqual(runs("x y z", "x y z"), []);
  // Words are told apart by their text alone, whatever it spells.
  assert.deepEqual(runs("constructor __proto__ toString", "toString __proto__ constructor"), [["", "toString __proto__"], ["__proto__ toString", ""]]);
});

test("applying the ranges gives the other version's words", () => {
  const live = ["one two three four five six seven eight nine ten"];
  const draft = ["zero one three four 4.5 five seven nine ten eleven"];
  const { dropped, added } = draftChanges(live, draft);
  const without = (text, ranges) => {
    let kept = "";
    let at = 0;
    for (const range of ranges) {
      kept += text.slice(at, range.start);
      at = range.end;
    }
    return (kept + text.slice(at)).split(/\s+/).filter(Boolean);
  };
  assert.deepEqual(without(live[0], dropped), without(draft[0], added));
  assert.deepEqual(without(live[0], dropped), "one three four five seven nine ten".split(" "));
});

test("nothing is marked past the limit on pairs of words", () => {
  assert.equal(WORD_PAIRS_LIMIT, 4_000_000);
  const text = (count, word) => Array.from({ length: count }, () => word).join(" ");
  // 2,000 by 2,000 words is the limit itself and still compared.
  const atLimit = draftChanges([text(2000, "a")], [text(2000, "b")]);
  assert.equal(atLimit.dropped.length, 1);
  assert.equal(atLimit.added.length, 1);
  assert.deepEqual(draftChanges([text(2001, "a")], [text(2000, "b")]), { dropped: [], added: [] });
});
