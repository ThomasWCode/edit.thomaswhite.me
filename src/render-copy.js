// The copy of a page shown in the preview frame (iframe srcdoc). It is built
// from the working source by splicing, never by re-serialising, so what the
// frame shows is the file as it will be saved:
//
// - every script, noscript and meta http-equiv is removed, so no site code,
//   refresh or consent banner runs, and a CSP meta (script-src 'none';
//   form-action 'none') is added first thing in <head>;
// - <base> points at the site, so /CSS/, /Fonts/ and /Images/ load from it;
// - frame.css (the edit states) is linked last in <head>, absolutely, because
//   of the <base>;
// - every element under main gets data-edit-key, and blocks, drafts, links,
//   images and locked parts get data-edit-role; editable blocks and images get
//   tabindex="0" so they can be reached from the keyboard;
// - a src, poster, srcset or <link> href naming a file the editor shows from
//   its own copy (one Claude placed, waiting to be saved, or a stylesheet the
//   editor holds: styleForFrame() below) points at its blob: URL in
//   `localFiles`;
// - every other src, poster, srcset and <link> href on the site (relative, or
//   from its root) is made absolute: Firefox's preloader ignores a srcdoc
//   document's <base>, and would first ask the editor's own origin for each.

import { hasAttribute, isElement } from "./page-model.js";
import { applySplices, escapeAttribute } from "./splice.js";

const REMOVED = (node) =>
  node.tagName === "script" || node.tagName === "noscript" || node.tagName === "base" ||
  (node.tagName === "meta" && hasAttribute(node, "http-equiv"));

function findElement(root, tagName) {
  for (const child of root.childNodes || []) {
    if (!isElement(child)) continue;
    if (child.tagName === tagName) return child;
    const found = findElement(child, tagName);
    if (found) return found;
  }
  return null;
}

export const FRAME_CSP = "script-src 'none'; form-action 'none'";

const MEDIA_ATTRIBUTES = ["src", "poster", "srcset"];

// The site path an address loads in the frame (its <base> is the site's
// root), or null for one elsewhere.
function sitePath(value, assetsOrigin) {
  try {
    const url = new URL(value.trim(), `${assetsOrigin}/`);
    return url.origin === new URL(assetsOrigin).origin ? decodeURIComponent(url.pathname.slice(1)) : null;
  } catch {
    return null;
  }
}

// An address the frame resolves against its <base>, as an absolute one on
// the site; null for one with a scheme, protocol-relative or a fragment.
function onSite(address, assetsOrigin) {
  const trimmed = address.trim();
  if (!trimmed || /^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(trimmed)) return null;
  try {
    return new URL(trimmed, `${assetsOrigin}/`).href;
  } catch {
    return null;
  }
}

// An attribute's value with each address of a local file swapped for its
// blob: URL and each other address on the site made absolute, or null when
// nothing changes.
function frameValue(name, value, localFiles, assetsOrigin) {
  const swap = (address) => localFiles.get(sitePath(address, assetsOrigin)) ?? onSite(address, assetsOrigin);
  if (name !== "srcset") return swap(value);
  // A srcset split as the HTML standard splits it, so an address may hold a
  // comma (a data: URL's, or a file's name): an address runs to whitespace,
  // less any commas it ends with, and its descriptors run to the next comma.
  // Everything but the swapped addresses is kept as written.
  const leading = /[\s,]*/y;
  const word = /\S+/y;
  const descriptors = /[^,]*/y;
  let result = "";
  let index = 0;
  let changed = false;
  while (index < value.length) {
    leading.lastIndex = index;
    const gap = leading.exec(value)[0];
    result += gap;
    index += gap.length;
    word.lastIndex = index;
    const found = word.exec(value);
    if (!found) break;
    const commas = /,*$/.exec(found[0])[0];
    const address = found[0].slice(0, found[0].length - commas.length);
    index = word.lastIndex;
    let rest = commas;
    if (!commas) {
      descriptors.lastIndex = index;
      rest = descriptors.exec(value)[0];
      index = descriptors.lastIndex;
    }
    const url = address ? swap(address) : null;
    if (url) changed = true;
    result += (url ?? address) + rest;
  }
  return changed ? result + value.slice(index) : null;
}

// The site paths a page's <link>s name, as the frame resolves them: a
// stylesheet the editor holds changes the page only if it is among them.
export function linkedPaths(model, assetsOrigin) {
  const paths = new Set();
  const walk = (node) => {
    for (const child of node.childNodes || []) {
      if (!isElement(child) || REMOVED(child)) continue;
      const href = child.tagName === "link" ? (child.attrs || []).find((item) => item.name === "href") : null;
      const path = href ? sitePath(href.value, assetsOrigin) : null;
      if (path) paths.add(path);
      walk(child);
    }
  };
  walk(model.document);
  return paths;
}

// ---- A stylesheet shown from the editor's copy ----
//
// The preview loads such a stylesheet from a blob: URL, which has no folder
// for its addresses to resolve against. So each address the site's file
// would load (in a url(), an @import string or an image-set() string) is
// made absolute, as the file at `path` on the site resolves it, or, when it
// names a file the editor shows from its bytes (`localFiles`, by site path:
// one Claude placed or Prepare media made, not yet on the site), pointed at
// that file's blob: URL; everything else is kept as written. An address
// holding a CSS escape, one with a scheme and a fragment alone (url(#id)
// names the page's own element) are left as they are.

// The index just past the string starting at `start`, or at the newline that
// ends it unclosed.
function stringEnd(css, start) {
  const quote = css[start];
  let index = start + 1;
  while (index < css.length) {
    const char = css[index];
    if (char === quote) return index + 1;
    if (char === "\n") return index;
    index += char === "\\" ? 2 : 1;
  }
  return css.length;
}

function absoluteAddress(address, base) {
  const trimmed = address.trim();
  if (!trimmed || trimmed.includes("\\") || /^([a-z][a-z0-9+.-]*:|#)/i.test(trimmed)) return null;
  try {
    return new URL(trimmed, base).href;
  } catch {
    return null;
  }
}

const IDENTIFIER = /(?:[A-Za-z0-9_\-\u0080-￿]|\\[^\n])+/y;

export function styleForFrame(css, path, assetsOrigin, localFiles = new Map()) {
  const base = `${assetsOrigin}/${path}`;
  const splices = [];
  // A string of the site's text as an absolute address, always in double
  // quotes: a URL's serialisation percent-encodes any " it holds, and a
  // blob: URL holds none.
  const swap = (start, end, address) => {
    const href = absoluteAddress(address, base);
    if (href) splices.push({ start, end, text: `"${localFiles.get(sitePath(href, assetsOrigin)) ?? href}"` });
  };
  const swapString = (start, end) => {
    if (end - start >= 2 && css[end - 1] === css[start]) swap(start, end, css.slice(start + 1, end - 1));
  };
  // The functions open around the scanner, innermost last, by lowercase name.
  const open = [];
  let importNext = false;
  let index = 0;
  while (index < css.length) {
    const char = css[index];
    if (css.startsWith("/*", index)) {
      const end = css.indexOf("*/", index + 2);
      index = end < 0 ? css.length : end + 2;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = stringEnd(css, index);
      if (importNext || /^(-webkit-)?image-set$/.test(open.at(-1) ?? "")) swapString(index, end);
      importNext = false;
      index = end;
      continue;
    }
    // Whitespace keeps an @import waiting for its address.
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    importNext = false;
    if (char === "@") {
      IDENTIFIER.lastIndex = index + 1;
      const name = IDENTIFIER.exec(css)?.[0] ?? "";
      importNext = name.toLowerCase() === "import";
      index += 1 + name.length;
      continue;
    }
    IDENTIFIER.lastIndex = index;
    const found = IDENTIFIER.exec(css);
    if (found) {
      index = IDENTIFIER.lastIndex;
      if (css[index] !== "(") continue;
      const name = found[0].toLowerCase();
      index += 1;
      if (name !== "url") {
        open.push(name);
        continue;
      }
      while (/\s/.test(css[index] ?? "")) index += 1;
      // url("…") is a function holding a string; its ")" closes it below.
      if (css[index] === '"' || css[index] === "'") {
        const end = stringEnd(css, index);
        swapString(index, end);
        open.push(name);
        index = end;
        continue;
      }
      // url(…) unquoted runs to its ")"; one holding a quote, a "(" or a
      // space before its end is a bad url and is left alone.
      const start = index;
      while (index < css.length && css[index] !== ")") index += css[index] === "\\" ? 2 : 1;
      const raw = css.slice(start, Math.min(index, css.length));
      if (index < css.length && !/["'(]|\S\s+\S/.test(raw)) swap(start, index, raw);
      index += 1;
      continue;
    }
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "(") open.push("");
    else if (char === ")") open.pop();
    index += 1;
  }
  return applySplices(css, splices);
}

export function renderCopy(model, { assetsOrigin, editorOrigin, localFiles = new Map() }) {
  const splices = [];
  const pointAddresses = (node) => {
    for (const child of node.childNodes || []) {
      if (!isElement(child) || REMOVED(child)) continue;
      const locations = child.sourceCodeLocation?.attrs;
      const names = child.tagName === "link" ? [...MEDIA_ATTRIBUTES, "href"] : MEDIA_ATTRIBUTES;
      for (const { name, value } of child.attrs || []) {
        if (!names.includes(name) || !locations?.[name]) continue;
        const changed = frameValue(name, value, localFiles, assetsOrigin);
        if (changed) splices.push({ start: locations[name].startOffset, end: locations[name].endOffset, text: `${name}="${escapeAttribute(changed)}"` });
      }
      pointAddresses(child);
    }
  };
  pointAddresses(model.document);
  const removeAll = (node) => {
    for (const child of node.childNodes || []) {
      if (!isElement(child)) continue;
      if (REMOVED(child) && child.sourceCodeLocation) {
        const { startOffset, endOffset } = child.sourceCodeLocation;
        splices.push({ start: startOffset, end: endOffset, text: "" });
        continue;
      }
      removeAll(child);
    }
  };
  removeAll(model.document);

  // data-editor tells the site's stylesheet this is the editor's copy, which
  // shows a live element and the new version drafted after it side by side.
  const html = findElement(model.document, "html");
  const htmlStart = html && html.sourceCodeLocation && html.sourceCodeLocation.startTag;
  if (htmlStart) splices.push({ start: htmlStart.startOffset + "<html".length, end: htmlStart.startOffset + "<html".length, text: " data-editor" });

  const head = findElement(model.document, "head");
  const headStart = head && head.sourceCodeLocation && head.sourceCodeLocation.startTag;
  const opening =
    `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">` +
    `<base href="${escapeAttribute(assetsOrigin)}/">`;
  const stylesheet = `<link rel="stylesheet" href="${escapeAttribute(editorOrigin)}/frame.css">`;
  if (headStart) {
    splices.push({ start: headStart.endOffset, end: headStart.endOffset, text: opening });
    const headEnd = head.sourceCodeLocation.endTag;
    const at = headEnd ? headEnd.startOffset : head.sourceCodeLocation.endOffset;
    splices.push({ start: at, end: at, text: stylesheet });
  } else {
    splices.push({ start: 0, end: 0, text: opening + stylesheet });
  }

  const editable = !model.readOnly;
  for (const [key, node] of model.nodeOf) {
    const roles = editable ? [...(model.roles.get(key) || [])] : [];
    let attributes = ` data-edit-key="${key}"`;
    if (roles.length) attributes += ` data-edit-role="${roles.join(" ")}"`;
    const focusable = roles.includes("block") || roles.includes("image") || roles.includes("gallery");
    if (focusable && !hasAttribute(node, "tabindex")) attributes += ` tabindex="0"`;
    const end = node.sourceCodeLocation.startTag.endOffset;
    // Before a self-closing "/", unless it ends an unquoted value
    // (<img src=/a.jpg/>), which the tokenizer counts as part of the value.
    const lastValueEnd = Math.max(0, ...Object.values(node.sourceCodeLocation.attrs || {}).map((location) => location.endOffset));
    const at = model.html[end - 2] === "/" && lastValueEnd <= end - 2 ? end - 2 : end - 1;
    splices.push({ start: at, end: at, text: attributes });
  }

  return applySplices(model.html, splices);
}
