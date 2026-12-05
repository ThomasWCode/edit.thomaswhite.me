// Claude writes its answers in Markdown. parseMarkdown() reads them into a
// tree of plain objects, which Ask Claude's panel (claude-panel.js) turns into
// elements, every piece of text set with textContent.
//
// What is read: CommonMark's blocks (paragraphs, ATX and setext headings,
// thematic breaks, block quotes, bullet and ordered lists, fenced and indented
// code, link reference definitions) and inlines (code spans, emphasis, links,
// images, autolinks, backslash escapes, entities, hard breaks), with GitHub's
// extensions: tables, task list items, strikethrough and bare URLs. Two
// departures, both on purpose:
// - Raw HTML is shown as the text it is, never as HTML (the editor's rule).
// - A line break inside a paragraph is kept, as GitHub shows comments, since
//   Claude breaks lines where it means them.
// Links keep only http, https and mailto addresses; anything else (a relative
// path, javascript:) leaves the link's text without a link.
//
// Blocks:  { type: "paragraph" | "heading", level?, children: Inline[] }
//          { type: "code", lang, text }   { type: "rule" }
//          { type: "quote", children: Block[] }
//          { type: "list", ordered, start, tight, items: [{ task: null | boolean, children: Block[] }] }
//          { type: "table", align: ("left" | "center" | "right" | null)[], head: Inline[][], rows: Inline[][][] }
// Inlines: { type: "text" | "code", text }   { type: "break" }
//          { type: "strong" | "em" | "del", children: Inline[] }
//          { type: "link", href, title, children: Inline[] }   { type: "image", href, alt }

export function parseMarkdown(text) {
  const defs = new Map();
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map(expandTabs);
  const blocks = parseBlocks(lines, defs);
  return blocks.map((block) => withInlines(block, defs));
}

// ---- Blocks ------------------------------------------------------------------------

const BLANK = /^[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const RULE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])(?=[ \t]|$)( *)/;
const DEFINITION = /^ {0,3}\[((?:[^\\[\]]|\\.){1,999})\]:[ \t]*(<[^<>\n]*>|\S+)(?:[ \t]+("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\)))?[ \t]*$/;
const TABLE_DELIMITER = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

function expandTabs(line) {
  let out = "";
  for (const char of line) out += char === "\t" ? " ".repeat(4 - (out.length % 4)) : char;
  return out;
}

const indentOf = (line) => line.length - line.trimStart().length;

// An opening fence, or null; a backtick fence's language can't hold a backtick.
function fenceOf(line) {
  const fence = FENCE.exec(line);
  return fence && !(fence[1][0] === "`" && fence[2].includes("`")) ? fence : null;
}
const isFence = (line) => Boolean(fenceOf(line));

// Takes `count` columns of indentation off a line, or what it has.
function unindent(line, count) {
  let taken = 0;
  while (taken < count && line[taken] === " ") taken += 1;
  return line.slice(taken);
}

// A list item's marker, or null: its indent, marker, and the column its
// content starts at.
function itemMarker(line) {
  const match = ITEM.exec(line);
  if (!match) return null;
  const [all, indent, marker, spaces] = match;
  const rest = line.slice(all.length);
  const empty = BLANK.test(rest);
  // Five spaces or more after the marker start indented code inside the item.
  const gap = empty || spaces.length > 4 ? 1 : spaces.length;
  const ordered = /\d/.test(marker[0]);
  return {
    indent: indent.length,
    marker,
    ordered,
    kind: ordered ? marker.at(-1) : marker,
    start: ordered ? Number.parseInt(marker, 10) : null,
    content: indent.length + marker.length + gap,
    empty,
  };
}

// Whether a line starts a block that ends a paragraph.
function interruptsParagraph(line) {
  if (isFence(line) || ATX.test(line) || RULE.test(line) || QUOTE.test(line)) return true;
  const item = itemMarker(line);
  // Only a bullet, or a list starting at 1, and not an empty one.
  return Boolean(item && !item.empty && (!item.ordered || item.start === 1));
}

function splitCells(line) {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  const cells = [];
  let cell = "";
  for (let index = 0; index < row.length; index += 1) {
    if (row[index] === "\\" && row[index + 1] === "|") {
      cell += "|";
      index += 1;
    } else if (row[index] === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += row[index];
    }
  }
  cells.push(cell.trim());
  return cells;
}

// Each block notes the lines it spans (from, to: its first and last line
// with text), so a list can tell whether blank lines part its items' blocks.
function parseBlocks(lines, defs) {
  const blocks = [];
  const add = (block, from, to) => blocks.push(Object.assign(block, { from, to }));
  let paragraph = null;
  let paragraphFrom = 0;
  const endParagraph = () => {
    if (paragraph) add({ type: "paragraph", raw: paragraph.join("\n") }, paragraphFrom, paragraphFrom + paragraph.length - 1);
    paragraph = null;
  };
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const from = index;
    if (BLANK.test(line)) {
      endParagraph();
      index += 1;
      continue;
    }
    const indent = indentOf(line);

    if (indent >= 4) {
      if (paragraph) {
        paragraph.push(line.trim());
        index += 1;
        continue;
      }
      // Indented code: to the last indented line, blank lines inside kept.
      const body = [];
      while (index < lines.length && (BLANK.test(lines[index]) || indentOf(lines[index]) >= 4)) body.push(unindent(lines[index++], 4));
      while (body.length && BLANK.test(body.at(-1))) body.pop();
      add({ type: "code", lang: "", text: body.join("\n") }, from, from + body.length - 1);
      continue;
    }

    const fence = fenceOf(line);
    if (fence) {
      endParagraph();
      const [, marks, info] = fence;
      const body = [];
      index += 1;
      // A fence left open runs to the end, as an answer still arriving does.
      while (index < lines.length) {
        const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[index]);
        if (closing && closing[1][0] === marks[0] && closing[1].length >= marks.length) break;
        body.push(unindent(lines[index], indent));
        index += 1;
      }
      add({ type: "code", lang: unescape(info.trim().split(/\s+/)[0] || ""), text: body.join("\n") }, from, Math.min(index, lines.length - 1));
      index += 1;
      continue;
    }

    const heading = ATX.exec(line);
    if (heading) {
      endParagraph();
      add({ type: "heading", level: heading[1].length, raw: (heading[2] || "").replace(/(?:^|[ \t]+)#+[ \t]*$/, "") }, from, from);
      index += 1;
      continue;
    }

    if (paragraph && SETEXT.test(line)) {
      add({ type: "heading", level: line.trim()[0] === "=" ? 1 : 2, raw: paragraph.join("\n") }, paragraphFrom, from);
      paragraph = null;
      index += 1;
      continue;
    }

    if (RULE.test(line)) {
      endParagraph();
      add({ type: "rule" }, from, from);
      index += 1;
      continue;
    }

    if (QUOTE.test(line)) {
      endParagraph();
      const inner = [];
      // A line without ">" carries on the quote's paragraph (a lazy line).
      while (index < lines.length) {
        const next = lines[index];
        if (QUOTE.test(next)) inner.push(next.replace(QUOTE, ""));
        else if (!BLANK.test(next) && !BLANK.test(inner.at(-1)) && !interruptsParagraph(next) && !isFence(inner.at(-1))) inner.push(next);
        else break;
        index += 1;
      }
      add({ type: "quote", children: parseBlocks(inner, defs) }, from, index - 1);
      continue;
    }

    const item = itemMarker(line);
    if (item && (!paragraph || interruptsParagraph(line))) {
      endParagraph();
      const list = { type: "list", ordered: item.ordered, start: item.start, tight: true, items: [] };
      index = parseList(lines, index, item, list, defs);
      let to = index - 1;
      while (to > from && BLANK.test(lines[to])) to -= 1;
      add(list, from, to);
      continue;
    }

    // A table: a header row, then a delimiter row with as many cells.
    if (line.includes("|") && index + 1 < lines.length && TABLE_DELIMITER.test(lines[index + 1]) && lines[index + 1].includes("|")) {
      const head = splitCells(line);
      const delimiter = splitCells(lines[index + 1]);
      if (head.length === delimiter.length) {
        endParagraph();
        const align = delimiter.map((cell) => (cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : cell.startsWith(":") ? "left" : null));
        const rows = [];
        index += 2;
        while (index < lines.length && !BLANK.test(lines[index]) && !interruptsParagraph(lines[index])) {
          const cells = splitCells(lines[index]);
          rows.push(head.map((_, column) => cells[column] ?? ""));
          index += 1;
        }
        add({ type: "table", align, head, rows }, from, index - 1);
        continue;
      }
    }

    if (!paragraph) {
      const definition = DEFINITION.exec(line);
      if (definition) {
        const label = normalizeLabel(definition[1]);
        let destination = definition[2];
        if (destination.startsWith("<")) destination = destination.slice(1, -1);
        if (label && !defs.has(label)) defs.set(label, { href: unescape(destination), title: definition[3] ? unescape(definition[3].slice(1, -1)) : null });
        index += 1;
        continue;
      }
      paragraph = [];
      paragraphFrom = from;
    }
    paragraph.push(line.trim());
    index += 1;
  }
  endParagraph();
  return blocks;
}

// The items of `list` from lines[index], whose first item is `first`: until
// a line that is neither in an item nor a next item of the same kind.
// Returns the index after the list.
function parseList(lines, index, first, list, defs) {
  let item = first;
  while (item) {
    // Content after more than four spaces stays indented: indented code.
    const body = [item.empty ? "" : lines[index].slice(item.content)];
    index += 1;
    let next = null;
    while (index < lines.length) {
      const line = lines[index];
      if (BLANK.test(line)) {
        // An item that starts empty ends at a blank line.
        if (item.empty && body.length === 1) break;
        body.push("");
        index += 1;
        continue;
      }
      if (indentOf(line) >= item.content) {
        body.push(line.slice(item.content));
        index += 1;
        continue;
      }
      const marker = itemMarker(line);
      if (marker && marker.kind === item.kind) {
        next = marker;
        break;
      }
      // A lazy line carries on the item's last paragraph; any other marker
      // starts a list of its own.
      if (!BLANK.test(body.at(-1)) && !marker && !interruptsParagraph(line) && !insideFence(body)) {
        body.push(line.trim());
        index += 1;
        continue;
      }
      break;
    }
    // Blank lines at the item's end are between items, or after the list.
    let trailing = 0;
    while (body.length > 1 && BLANK.test(body.at(-1))) {
      body.pop();
      trailing += 1;
    }
    if (trailing && next) list.tight = false;
    if (!next) index -= trailing;
    let task = null;
    const box = /^\[([ xX])\](?:[ \t]+|$)/.exec(body[0]);
    if (box && (body[0].length > box[0].length || body.length > 1)) {
      task = box[1] !== " ";
      body[0] = body[0].slice(box[0].length);
    }
    const children = parseBlocks(body, defs);
    // A blank line between two of the item's blocks makes the list loose.
    if (children.some((child, at) => at && child.from > children[at - 1].to + 1)) list.tight = false;
    list.items.push({ task, children });
    item = next;
  }
  return index;
}

// Whether an item's lines end inside a fenced block.
function insideFence(body) {
  let open = null;
  for (const line of body) {
    if (!open) {
      open = fenceOf(line)?.[1] ?? null;
      continue;
    }
    const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (closing && closing[1][0] === open[0] && closing[1].length >= open.length) open = null;
  }
  return Boolean(open);
}

// ---- Inlines -----------------------------------------------------------------------

function withInlines(block, defs) {
  switch (block.type) {
    case "paragraph":
      return { type: "paragraph", children: parseInline(block.raw, defs) };
    case "heading":
      return { type: "heading", level: block.level, children: parseInline(block.raw, defs) };
    case "quote":
      return { type: "quote", children: block.children.map((child) => withInlines(child, defs)) };
    case "list":
      return { type: "list", ordered: block.ordered, start: block.start, tight: block.tight, items: block.items.map((item) => ({ task: item.task, children: item.children.map((child) => withInlines(child, defs)) })) };
    case "table":
      return { type: "table", align: block.align, head: block.head.map((cell) => parseInline(cell, defs)), rows: block.rows.map((row) => row.map((cell) => parseInline(cell, defs))) };
    case "code":
      return { type: "code", lang: block.lang, text: block.text };
    default:
      return { type: block.type };
  }
}

const PUNCTUATION = /[!-/:-@[-`{-~\p{P}\p{S}]/u;
const ESCAPABLE = /[!-/:-@[-`{-~]/;
const isSpace = (char) => char === undefined || /\s/u.test(char);
const isPunctuation = (char) => char !== undefined && PUNCTUATION.test(char);

const ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", reg: "®", trade: "™", hellip: "…",
  mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»", times: "×",
  divide: "÷", deg: "°", plusmn: "±", middot: "·", bull: "•", rarr: "→", larr: "←", harr: "↔", uarr: "↑",
  darr: "↓", rArr: "⇒", lArr: "⇐", le: "≤", ge: "≥", ne: "≠", minus: "−", euro: "€", pound: "£", yen: "¥",
  cent: "¢", sect: "§", para: "¶", shy: "­", zwj: "‍", zwnj: "‌", check: "✓", infin: "∞",
  frac12: "½", frac14: "¼", frac34: "¾", sup2: "²", sup3: "³", micro: "µ", alpha: "α", beta: "β", gamma: "γ",
  delta: "δ", pi: "π", sigma: "σ", theta: "θ", lambda: "λ", mu: "μ", omega: "ω", Delta: "Δ", Omega: "Ω",
};
const ENTITY = /^&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/;

function codePoint(value) {
  return value === 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff) ? "�" : String.fromCodePoint(value);
}

// An entity at the start of `text` as { text, length }, or null when it
// isn't one this knows.
function entityAt(text) {
  const match = ENTITY.exec(text);
  if (!match) return null;
  if (match[1]) return { text: codePoint(Number.parseInt(match[1], 10)), length: match[0].length };
  if (match[2]) return { text: codePoint(Number.parseInt(match[2], 16)), length: match[0].length };
  return Object.hasOwn(ENTITIES, match[3]) ? { text: ENTITIES[match[3]], length: match[0].length } : null;
}

// Backslash escapes and entities, in a link's address or title, a code
// block's language.
function unescape(text) {
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\\" && ESCAPABLE.test(text[index + 1] ?? "")) {
      out += text[index + 1];
      index += 1;
    } else if (text[index] === "&") {
      const entity = entityAt(text.slice(index));
      out += entity ? entity.text : "&";
      if (entity) index += entity.length - 1;
    } else {
      out += text[index];
    }
  }
  return out;
}

const normalizeLabel = (label) => label.trim().replace(/\s+/g, " ").toLowerCase();

// The address a link may have, or null.
export function safeHref(address) {
  if (/^www\./i.test(address)) address = `https://${address}`;
  try {
    const url = new URL(address);
    return ["http:", "https:", "mailto:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function runLength(text, at) {
  let end = at;
  while (text[end] === text[at]) end += 1;
  return end - at;
}

// A link's "(destination "title")" from text[at] (the "("), as { href,
// title, end } or null.
function inlineTarget(text, at) {
  let index = at + 1;
  const skip = () => {
    while (index < text.length && /[ \t\n]/.test(text[index])) index += 1;
  };
  skip();
  let destination = "";
  if (text[index] === "<") {
    const close = text.indexOf(">", index);
    if (close === -1 || text.slice(index + 1, close).includes("\n")) return null;
    destination = text.slice(index + 1, close);
    index = close + 1;
  } else {
    let depth = 0;
    const from = index;
    while (index < text.length && !/[\s\x00-\x1f]/.test(text[index])) {
      if (text[index] === "\\" && ESCAPABLE.test(text[index + 1] ?? "")) {
        index += 2;
        continue;
      }
      if (text[index] === "(") depth += 1;
      if (text[index] === ")") {
        if (depth === 0) break;
        depth -= 1;
      }
      index += 1;
    }
    if (depth) return null;
    destination = text.slice(from, index);
  }
  const beforeTitle = index;
  skip();
  let title = null;
  const quote = text[index];
  if (index > beforeTitle && (quote === '"' || quote === "'" || quote === "(")) {
    const closer = quote === "(" ? ")" : quote;
    let end = index + 1;
    while (end < text.length && text[end] !== closer) end += text[end] === "\\" ? 2 : 1;
    if (end >= text.length) return null;
    title = unescape(text.slice(index + 1, end));
    index = end + 1;
    skip();
  }
  if (text[index] !== ")") return null;
  return { href: unescape(destination), title, end: index + 1 };
}

function parseInline(raw, defs) {
  const text = raw.replace(/[ \t]+$/, "");
  const nodes = [];
  const brackets = [];
  const pushText = (value) => {
    const last = nodes.at(-1);
    if (last?.type === "text" && !last.bracket) last.text += value;
    else nodes.push({ type: "text", text: value });
  };
  let index = 0;
  while (index < text.length) {
    const char = text[index];

    if (char === "\\") {
      const next = text[index + 1];
      if (next === "\n") {
        nodes.push({ type: "break" });
        index += 2;
        while (text[index] === " ") index += 1;
      } else if (next !== undefined && ESCAPABLE.test(next)) {
        pushText(next);
        index += 2;
      } else {
        pushText("\\");
        index += 1;
      }
      continue;
    }

    if (char === "`") {
      const length = runLength(text, index);
      let search = text.indexOf("`", index + length);
      let close = -1;
      while (search !== -1) {
        const found = runLength(text, search);
        if (found === length) {
          close = search;
          break;
        }
        search = text.indexOf("`", search + found);
      }
      if (close === -1) {
        pushText("`".repeat(length));
        index += length;
        continue;
      }
      // Line breaks inside a span are spaces, and one space on each side is
      // dropped, so `` `x` `` can show a backtick.
      let code = text.slice(index + length, close).replace(/\n/g, " ");
      if (code.length > 1 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
      nodes.push({ type: "code", text: code });
      index = close + length;
      continue;
    }

    if (char === "*" || char === "_" || char === "~") {
      const length = runLength(text, index);
      const before = text[index - 1];
      const after = text[index + length];
      const left = !isSpace(after) && (!isPunctuation(after) || isSpace(before) || isPunctuation(before));
      const right = !isSpace(before) && (!isPunctuation(before) || isSpace(after) || isPunctuation(after));
      const run = char === "_" ? { open: left && (!right || isPunctuation(before)), close: right && (!left || isPunctuation(after)) } : { open: left, close: right };
      // Strikethrough takes one or two tildes; a longer run is text.
      if (char === "~" && length > 2) pushText(char.repeat(length));
      else nodes.push({ type: "delimiter", char, count: length, length, open: run.open, close: run.close });
      index += length;
      continue;
    }

    if (char === "[" || (char === "!" && text[index + 1] === "[")) {
      const image = char === "!";
      nodes.push({ type: "text", text: image ? "![" : "[", bracket: true });
      brackets.push({ node: nodes.length - 1, image, active: true, from: index + (image ? 2 : 1) });
      index += image ? 2 : 1;
      continue;
    }

    if (char === "]") {
      const opener = brackets.pop();
      if (!opener || !opener.active) {
        pushText("]");
        index += 1;
        continue;
      }
      const label = text.slice(opener.from, index);
      let target = null;
      let end = index + 1;
      if (text[index + 1] === "(") {
        target = inlineTarget(text, index + 1);
        if (target) end = target.end;
      }
      if (!target && text[index + 1] === "[") {
        const close = text.indexOf("]", index + 2);
        if (close !== -1) {
          const reference = text.slice(index + 2, close);
          const def = defs.get(normalizeLabel(reference || label));
          if (def) {
            target = def;
            end = close + 1;
          }
        }
      }
      if (!target && defs.has(normalizeLabel(label))) target = defs.get(normalizeLabel(label));
      if (!target) {
        nodes[opener.node].bracket = false;
        pushText("]");
        index += 1;
        continue;
      }
      const inner = processEmphasis(nodes.splice(opener.node).slice(1));
      if (opener.image) {
        nodes.push({ type: "image", href: safeHref(target.href), alt: plainText(inner) });
      } else {
        nodes.push({ type: "link", href: safeHref(target.href), title: target.title, children: withoutLinks(inner) });
        // No link inside a link: the brackets before this one are text now.
        for (const earlier of brackets) if (!earlier.image) earlier.active = false;
      }
      index = end;
      continue;
    }

    if (char === "<") {
      const auto = /^<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/.exec(text.slice(index));
      const email = /^<([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/.exec(text.slice(index));
      if (auto || email) {
        const address = auto ? auto[1] : email[1];
        nodes.push({ type: "link", href: safeHref(auto ? address : `mailto:${address}`), title: null, children: [{ type: "text", text: address }] });
        index += (auto ?? email)[0].length;
        continue;
      }
    }

    if (char === "&") {
      const entity = entityAt(text.slice(index));
      if (entity) {
        pushText(entity.text);
        index += entity.length;
        continue;
      }
    }

    if (char === "\n") {
      const last = nodes.at(-1);
      if (last?.type === "text") last.text = last.text.replace(/ +$/, "");
      nodes.push({ type: "break" });
      index += 1;
      while (text[index] === " ") index += 1;
      continue;
    }

    // A bare URL (GitHub's extended autolink), after a space or the start.
    if ((char === "h" || char === "w" || char === "H" || char === "W") && (index === 0 || /[\s*_~(]/.test(text[index - 1]))) {
      const bare = /^(?:https?:\/\/|www\.)[^\s<]*/i.exec(text.slice(index));
      if (bare && /^(?:https?:\/\/|www\.)[A-Za-z0-9-]/i.test(bare[0])) {
        let url = bare[0].replace(/[?!.,:*_~'"]+$/, "");
        // A closing parenthesis without its opener isn't part of it.
        while (url.endsWith(")") && (url.match(/\)/g) || []).length > (url.match(/\(/g) || []).length) url = url.slice(0, -1).replace(/[?!.,:*_~'"]+$/, "");
        const href = safeHref(url);
        if (href) {
          nodes.push({ type: "link", href, title: null, children: [{ type: "text", text: url }] });
          index += url.length;
          continue;
        }
      }
    }

    pushText(char);
    index += 1;
  }
  return merged(processEmphasis(nodes));
}

// CommonMark's "process emphasis": each closing run, from the left, matched
// with the nearest opening run of the same character before it.
function processEmphasis(nodes) {
  let closerAt = 0;
  while (closerAt < nodes.length) {
    const closer = nodes[closerAt];
    if (closer.type !== "delimiter" || !closer.close || !closer.count) {
      closerAt += 1;
      continue;
    }
    let openerAt = closerAt - 1;
    for (; openerAt >= 0; openerAt -= 1) {
      const opener = nodes[openerAt];
      if (opener.type !== "delimiter" || opener.char !== closer.char || !opener.open || !opener.count) continue;
      if (closer.char === "~") {
        if (opener.count === closer.count) break;
        continue;
      }
      // The rule of three: a run that can both open and close doesn't match
      // one whose lengths sum to a multiple of 3, unless both are.
      if ((opener.close || closer.open) && (opener.length + closer.length) % 3 === 0 && (opener.length % 3 || closer.length % 3)) continue;
      break;
    }
    if (openerAt < 0) {
      closerAt += 1;
      continue;
    }
    const opener = nodes[openerAt];
    const use = closer.char === "~" ? closer.count : opener.count >= 2 && closer.count >= 2 ? 2 : 1;
    const type = closer.char === "~" ? "del" : use === 2 ? "strong" : "em";
    const inside = nodes.slice(openerAt + 1, closerAt).map(asText);
    nodes.splice(openerAt + 1, closerAt - openerAt - 1, { type, children: merged(inside) });
    opener.count -= use;
    closer.count -= use;
    closerAt = openerAt + 2;
    if (!opener.count) {
      nodes.splice(openerAt, 1);
      closerAt -= 1;
    }
    if (!closer.count) nodes.splice(closerAt, 1);
  }
  return nodes.map(asText);
}

// A delimiter run left unmatched, or a bracket, is text.
function asText(node) {
  if (node.type === "delimiter") return { type: "text", text: node.char.repeat(node.count) };
  if (node.type === "text" && "bracket" in node) return { type: "text", text: node.text };
  return node;
}

function merged(nodes) {
  const out = [];
  for (const node of nodes) {
    if (node.type === "text" && !node.text) continue;
    const last = out.at(-1);
    if (node.type === "text" && last?.type === "text") last.text += node.text;
    else out.push(node.type === "text" ? { type: "text", text: node.text } : node);
  }
  return out;
}

// A link's text can't hold another link (a bare URL inside one, say).
function withoutLinks(nodes) {
  return merged(nodes.flatMap((node) => (node.type === "link" ? withoutLinks(node.children) : node.children ? [{ ...node, children: withoutLinks(node.children) }] : [node])));
}

export function plainText(nodes) {
  return nodes.map((node) => (node.type === "break" ? " " : node.type === "image" ? node.alt : node.children ? plainText(node.children) : node.text)).join("");
}
