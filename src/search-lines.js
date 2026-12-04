// The line matching behind Ask Claude's search_site, kept pure so the unit
// tests cover it. It runs in a Web Worker (search-worker.js): a regular
// expression Claude writes can backtrack for ever, and only a worker can be
// stopped mid-match. claude-tools.js reads the files and words the result.

export const MAX_SEARCH_HITS = 100;
export const MAX_SEARCH_LINE = 5000;

// A search stopped for running over its time budget (search-runner.js).
export class SearchTimeout extends Error {
  constructor(budgetMs) {
    super(`The search took over ${budgetMs / 1000} seconds and was stopped.`);
    this.name = "SearchTimeout";
  }
}

// files: [{ path, text }]. query: { pattern, regex, ignoreCase }, the pattern
// already checked as a valid expression. Returns { hits, total, skippedLines,
// foundPaths }: hits are "path:line: text", at most MAX_SEARCH_HITS.
export function searchLines(files, { pattern, regex, ignoreCase }) {
  let matches;
  if (regex) {
    const expression = new RegExp(pattern, ignoreCase ? "i" : "");
    matches = (line) => expression.test(line);
  } else {
    const needle = ignoreCase ? pattern.toLowerCase() : pattern;
    matches = (line) => (ignoreCase ? line.toLowerCase() : line).includes(needle);
  }
  const hits = [];
  const foundPaths = [];
  let total = 0;
  let skippedLines = 0;
  for (const { path, text } of files) {
    let found = false;
    text.split("\n").forEach((line, index) => {
      if (line.length > MAX_SEARCH_LINE) {
        skippedLines += 1;
        return;
      }
      if (!matches(line)) return;
      found = true;
      total += 1;
      if (hits.length < MAX_SEARCH_HITS) hits.push(`${path}:${index + 1}: ${line.trim().slice(0, 300)}`);
    });
    if (found) foundPaths.push(path);
  }
  return { hits, total, skippedLines, foundPaths };
}
