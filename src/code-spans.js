// Claude marks code in its answers with backticks, as Markdown does: `CODE`
// inline, and fenced blocks between lines of ```. codeSpans() splits a text
// into the pieces Ask Claude's panel shows: { type: "text" }, { type: "code" }
// (an inline span) and { type: "block" } (a fenced block), each with its text.
// It follows CommonMark's rules for those two alone; nothing else in Markdown
// is read. The pieces stay text: the panel puts each in an element with
// textContent, never parsed as HTML.

// A fence opens a line, indented at most three spaces, with at least three
// backticks; what follows (the language) can't hold a backtick.
const OPENING = /^ {0,3}(`{3,})[^`]*$/;
const CLOSING = /^ {0,3}(`{3,})[ \t]*$/;
// A blank line ends a paragraph, and no span reaches over one.
const BLANK_LINE = /\n[ \t]*\n/;

export function codeSpans(text) {
  const pieces = [];
  const lines = text.split("\n");
  let plain = [];
  let index = 0;
  while (index < lines.length) {
    const fence = OPENING.exec(lines[index]);
    if (!fence) {
      plain.push(lines[index]);
      index += 1;
      continue;
    }
    // The block's element breaks the line itself, so the line breaks on
    // either side of the fence are left out of the text around it.
    if (plain.length) inlineSpans(plain.join("\n"), pieces);
    plain = [];
    const body = [];
    index += 1;
    // A fence left open runs to the end, as an answer still arriving does.
    while (index < lines.length) {
      const closing = CLOSING.exec(lines[index]);
      if (closing && closing[1].length >= fence[1].length) break;
      body.push(lines[index]);
      index += 1;
    }
    pieces.push({ type: "block", text: body.join("\n") });
    index += 1;
  }
  if (plain.length) inlineSpans(plain.join("\n"), pieces);
  return pieces;
}

// Inline spans: a run of backticks opens one, and the next run of exactly as
// many closes it; a run nothing closes is shown as typed.
function inlineSpans(text, pieces) {
  let start = 0;
  let at = text.indexOf("`");
  while (at !== -1) {
    const end = runEnd(text, at);
    const close = closingRun(text, end, end - at);
    if (close === -1) {
      at = text.indexOf("`", end);
      continue;
    }
    if (at > start) pieces.push({ type: "text", text: text.slice(start, at) });
    // Line breaks inside a span are spaces, and one space on each side is
    // dropped, so `` `x` `` can show a backtick.
    let code = text.slice(end, close).replace(/\n/g, " ");
    if (code.length > 1 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
    pieces.push({ type: "code", text: code });
    start = close + (end - at);
    at = text.indexOf("`", start);
  }
  if (start < text.length) pieces.push({ type: "text", text: text.slice(start) });
}

function runEnd(text, at) {
  let end = at;
  while (text[end] === "`") end += 1;
  return end;
}

// Where the run of `length` backticks closing a span opened before `from`
// starts, or -1.
function closingRun(text, from, length) {
  let search = text.indexOf("`", from);
  while (search !== -1) {
    if (BLANK_LINE.test(text.slice(from, search))) return -1;
    const end = runEnd(text, search);
    if (end - search === length) return search;
    search = text.indexOf("`", end);
  }
  return -1;
}
