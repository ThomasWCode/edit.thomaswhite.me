// Which files of the site repository the editor offers, and how it names them.
// The published-HTML rule mirrors listPublishedHtml() in the site's
// scripts/content-review.mjs: every .html file outside these folders and
// outside dot- or underscore-folders.

const SKIPPED_DIRECTORIES = new Set([
  ".git", ".github", ".lighthouseci", "CSS", "Fonts", "Images", "JS", "docs", "node_modules",
  "playwright-report", "scripts", "test-results", "tests",
]);

// Whether a change to `path` can move a captured page's pixels, so the visual
// baselines need refreshing: the captured pages and the shared files they load.
export function movesBaselines(target, path) {
  return target.visualBaselinePages.includes(path) || target.visualBaselineFolders.some((folder) => path.startsWith(folder));
}

export function isPublishedHtml(path) {
  if (!path.endsWith(".html")) return false;
  const folders = path.split("/").slice(0, -1);
  return folders.every((folder) => !SKIPPED_DIRECTORIES.has(folder) && !folder.startsWith(".") && !folder.startsWith("_"));
}

export function readOnlyReason(target, path) {
  if (!target.lockedFiles.includes(path)) return null;
  if (path === "cv.html") {
    return "The CV is printed to Tom-White-CV.pdf, so change it in a Claude session that rebuilds the PDF too.";
  }
  return "This page only redirects to another address.";
}

// How the editor opens a file: "page" (the preview), "markdown" (the Record
// and the blog sources) or "text" (anything else Ask Claude changed, such as
// CSS, JavaScript or the page manifest: a plain text box).
export function fileKind(target, path) {
  if (isPublishedHtml(path)) return "page";
  const { record, blogSources } = target.markdown;
  if (path === record || (path.startsWith(blogSources) && path.endsWith(".md") && path !== `${blogSources}README.md`)) return "markdown";
  return "text";
}

// Markdown files the editor opens as plain text: the record and the blog sources.
export function markdownFiles(target, paths) {
  const { record, blogSources } = target.markdown;
  const sources = paths
    .filter((path) => path.startsWith(blogSources) && path.endsWith(".md") && path !== `${blogSources}README.md`)
    .sort();
  return { record: paths.includes(record) ? record : null, blogSources: sources };
}

// Pages in the target's order: exact names first, a folder entry ("blog/")
// placing that folder's other pages alphabetically, then any page not listed,
// then `last` (the locked files).
export function sortPages(paths, { order = [], last = [] } = {}) {
  const rank = (path) => {
    if (last.includes(path)) return [2, last.indexOf(path)];
    const exact = order.indexOf(path);
    if (exact >= 0) return [0, exact];
    const folder = order.findIndex((item) => item.endsWith("/") && path.startsWith(item));
    return folder >= 0 ? [0, folder] : [1, 0];
  };
  return [...paths].sort((a, b) => {
    const [groupA, placeA] = rank(a);
    const [groupB, placeB] = rank(b);
    return groupA - groupB || placeA - placeB || a.localeCompare(b);
  });
}

// A readable label before the page's <title> is known: "physics/magnetic-newtons-cradle.html"
// becomes "Physics / Magnetic newtons cradle".
export function fallbackLabel(path) {
  if (path === "index.html") return "Home";
  const words = path
    .replace(/\.html$/, "")
    .replace(/\/index$/, "")
    .split("/")
    .map((part) => part.replace(/[-_]+/g, " ").replace(/&/g, " & "));
  return words.map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" / ");
}

// "Programming | Tom White" becomes "Programming".
export function labelFromTitle(title) {
  return title.replace(/\s*\|\s*Tom White\s*$/, "").trim();
}

// The live address of a page: its permalink on the target's site.
export function liveUrl(target, permalink) {
  return `${target.assets}${permalink || "/"}`;
}
