// The Web Worker that runs one search_site search (search-lines.js), so a
// runaway regular expression can be stopped with terminate() instead of
// freezing the editor. Started per search by search-runner.js.
import { searchLines } from "./search-lines.js";

self.onmessage = (event) => {
  const { files, query } = event.data;
  self.postMessage(searchLines(files, query));
};
