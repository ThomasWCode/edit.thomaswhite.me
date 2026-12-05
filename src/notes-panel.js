// The Notes panel: Tom's checklist of things to do or change on the site
// (notes.js keeps it and saves it to GitHub). It takes the side panel's place
// while open, as Ask Claude does, so the page stays in view beside it.

import { button, h } from "./dom.js";
import { NOTES_STATES } from "./notes.js";

export function createNotesPanel({ root, notes, confirm }) {
  const openListeners = new Set();
  let isOpen = false;
  // The item deleted last, for Undo: { index, item }.
  let removed = null;
  let shownList = null;

  const status = h("p", { class: "notes-status", role: "status" });
  const input = h("input", {
    type: "text",
    class: "text-input notes-input",
    "aria-label": "New note",
    placeholder: "Something to do or change on the site",
    maxlength: "500",
  });
  const add = () => {
    if (!input.value.trim()) return;
    removed = null;
    notes.add(input.value);
    input.value = "";
    input.focus();
  };
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      add();
    }
  });
  const list = h("ul", { class: "notes-list", "aria-label": "Notes" });
  const empty = h("p", { class: "notes-empty small" }, "No notes yet.");
  const undoRow = h("p", { class: "notes-undo small", hidden: true });
  const clearButton = button("Clear ticked", clearDone, { kind: "quiet", small: true, title: "Delete every ticked note" });

  root.replaceChildren(
    h(
      "div",
      { class: "notes-head" },
      h("h2", {}, "Notes"),
      button("Hide", () => setOpen(false), { kind: "quiet", small: true, title: "Hide the notes and show the selection panel" }),
    ),
    h("p", { class: "small notes-about" }, "Things to do or change on the site, for you alone: kept on GitHub in the editor's private repository, on every device you sign in on."),
    status,
    h("div", { class: "notes-add" }, input, button("Add", add, { kind: "primary", small: true })),
    undoRow,
    empty,
    list,
    h("div", { class: "button-row" }, clearButton),
  );

  async function clearDone() {
    const count = notes.items.filter((item) => item.done).length;
    if (!count) return;
    const ok = await confirm({
      title: "Clear ticked notes?",
      message: `${count === 1 ? "One ticked note goes" : `${count} ticked notes go`} from every device.`,
      confirm: "Clear them",
      kind: "danger",
    });
    if (!ok) return;
    removed = null;
    notes.clearDone();
  }

  function renderStatus() {
    const problem = notes.problem;
    const children = [problem ? problem.message : NOTES_STATES[notes.status] || ""];
    if (problem) children.push(" ", button("Try again", () => notes.load(), { small: true }));
    status.replaceChildren(...children);
    status.dataset.state = problem ? "problem" : notes.status;
  }

  function renderUndo() {
    undoRow.hidden = !removed;
    if (!removed) return;
    undoRow.replaceChildren(
      `Deleted “${removed.item.text}”. `,
      button("Undo", () => {
        const { index, item } = removed;
        removed = null;
        notes.restore(index, item);
      }, { kind: "quiet", small: true }),
    );
  }

  // Where CSS can't size a text box to its content (field-sizing), its
  // height follows its text; a hidden one is sized when the panel opens.
  const sizedByCss = Boolean(globalThis.CSS && globalThis.CSS.supports("field-sizing", "content"));
  function fitHeight(text) {
    if (sizedByCss || !text.isConnected || root.hidden) return;
    text.style.height = "auto";
    text.style.height = `${text.scrollHeight + text.offsetHeight - text.clientHeight}px`;
  }

  function itemRow(item, index) {
    const done = h("input", { type: "checkbox", class: "notes-done", "aria-label": `Done: ${item.text}` });
    done.checked = item.done;
    done.addEventListener("change", () => {
      removed = null;
      notes.setDone(index, done.checked);
    });
    // A text box as tall as its note, which wraps; Enter finishes it, so a
    // note stays one line in the file.
    const text = h("textarea", { class: "notes-text", "aria-label": "Note", rows: "1", maxlength: "500" });
    text.value = item.text;
    text.addEventListener("input", () => fitHeight(text));
    // A rewording counts once it is finished: Enter or leaving the box.
    const commit = () => {
      if (text.value.trim() && text.value !== item.text) notes.setText(index, text.value);
      else text.value = item.text;
    };
    text.addEventListener("change", commit);
    text.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        text.blur();
      } else if (event.key === "Escape") {
        text.value = item.text;
        text.blur();
      }
    });
    const remove = h("button", { type: "button", class: "button button--quiet button--small notes-remove", "aria-label": `Delete “${item.text}”`, title: "Delete this note" }, "×");
    remove.addEventListener("click", () => {
      removed = { index, item };
      notes.remove(index);
    });
    return h("li", { class: "notes-item", dataset: { done: item.done ? "true" : "false" } }, done, text, remove);
  }

  function render() {
    renderStatus();
    renderUndo();
    const items = notes.items;
    const key = JSON.stringify(items);
    // Drawn again only when the list itself changed, so a status change
    // doesn't take the caret out of a note being reworded.
    if (key !== shownList) {
      shownList = key;
      list.replaceChildren(...items.map(itemRow));
    }
    for (const text of list.querySelectorAll(".notes-text")) fitHeight(text);
    empty.hidden = items.length > 0;
    clearButton.hidden = !items.some((item) => item.done);
  }

  notes.onChange(render);
  render();

  function setOpen(open) {
    if (open === isOpen) return;
    isOpen = open;
    root.hidden = !open;
    for (const listener of openListeners) listener(open);
    if (open) {
      for (const text of list.querySelectorAll(".notes-text")) fitHeight(text);
      input.focus();
    }
  }

  root.hidden = true;

  return {
    get isOpen() {
      return isOpen;
    },
    setOpen,
    toggle: () => setOpen(!isOpen),
    onOpenChange(listener) {
      openListeners.add(listener);
    },
  };
}
