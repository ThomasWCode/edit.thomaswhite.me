// The Notes panel: Tom's checklist of things to do or change on the site
// (notes.js keeps it and saves it to GitHub). It takes the side panel's place
// while open, as Ask Claude does, so the page stays in view beside it.

import { button, h } from "./dom.js";
import { indexOfNote, NOTES_STATES } from "./notes.js";

export function createNotesPanel({ root, notes, confirm }) {
  const openListeners = new Set();
  let isOpen = false;
  // The item deleted last, for Undo: { index, item }.
  let removed = null;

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
  // height follows its text. One out of sight has nothing to measure (the
  // panel closed, folded away, or behind the page on a phone): it is sized
  // when the panel shows, and again when the panel's width changes how its
  // text wraps.
  const sizedByCss = Boolean(globalThis.CSS && globalThis.CSS.supports("field-sizing", "content"));
  function fitHeight(text) {
    if (sizedByCss || !text.isConnected || !root.offsetWidth) return;
    text.style.height = "auto";
    text.style.height = `${text.scrollHeight + text.offsetHeight - text.clientHeight}px`;
  }
  if (!sizedByCss && globalThis.ResizeObserver) {
    let width = 0;
    new ResizeObserver(() => {
      if (root.offsetWidth === width) return;
      width = root.offsetWidth;
      // After this round of observations, so the new heights aren't one.
      requestAnimationFrame(() => {
        for (const text of list.querySelectorAll(".notes-text")) fitHeight(text);
      });
    }).observe(root);
  }

  // One row per note, kept from one drawing to the next and updated in place,
  // so a note being reworded keeps its text box, caret and typing when the
  // list changes around it (another device's notes merged in, say). A row
  // names its note by text and occurrence, found again at each click.
  let rows = new Map();
  const rowKey = (text, occurrence) => JSON.stringify([text, occurrence]);
  const indexOf = (row) => indexOfNote(notes.items, row.note, row.occurrence);

  function makeRow(note, occurrence) {
    const row = { note, occurrence, key: rowKey(note, occurrence) };
    row.done = h("input", { type: "checkbox", class: "notes-done" });
    row.done.addEventListener("change", () => {
      removed = null;
      const index = indexOf(row);
      if (index !== -1) notes.setDone(index, row.done.checked);
    });
    // A text box as tall as its note, which wraps; Enter finishes it, so a
    // note stays one line in the file.
    row.text = h("textarea", { class: "notes-text", "aria-label": "Note", rows: "1", maxlength: "500" });
    row.text.value = note;
    row.text.addEventListener("input", () => fitHeight(row.text));
    // A rewording counts once it is finished: Enter or leaving the box. A
    // note that went meanwhile (deleted on another device) comes back reworded.
    row.text.addEventListener("change", () => {
      const value = row.text.value;
      if (!value.trim() || value === row.note) {
        row.text.value = row.note;
        return;
      }
      const index = indexOf(row);
      // The row is renamed for its new text before the list redraws, so it
      // is kept: added at the end, or at its own place.
      const before = index === -1 ? notes.items : notes.items.slice(0, index);
      rows.delete(row.key);
      row.note = value;
      row.occurrence = before.filter((item) => item.text === value).length;
      row.key = rowKey(value, row.occurrence);
      rows.set(row.key, row);
      if (index === -1) notes.add(value);
      else notes.setText(index, value);
    });
    row.text.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        row.text.blur();
      } else if (event.key === "Escape") {
        row.text.value = row.note;
        row.text.blur();
      }
    });
    row.remove = h("button", { type: "button", class: "button button--quiet button--small notes-remove", title: "Delete this note" }, "×");
    row.remove.addEventListener("click", () => {
      const index = indexOf(row);
      if (index === -1) return;
      removed = { index, item: notes.items[index] };
      notes.remove(index);
    });
    row.element = h("li", { class: "notes-item" }, h("label", { class: "notes-tick" }, row.done), row.text, row.remove);
    return row;
  }

  function updateRow(row, item) {
    row.done.checked = item.done;
    row.done.setAttribute("aria-label", `Done: ${item.text}`);
    row.remove.setAttribute("aria-label", `Delete “${item.text}”`);
    row.element.dataset.done = item.done ? "true" : "false";
  }

  // A row whose text box holds a rewording not yet finished.
  const isRewording = (row) => row.text === root.ownerDocument.activeElement && row.text.value !== row.note;

  function renderList(items) {
    const seen = new Map();
    const wanted = items.map((item) => {
      const occurrence = seen.get(item.text) || 0;
      seen.set(item.text, occurrence + 1);
      const row = rows.get(rowKey(item.text, occurrence)) || makeRow(item.text, occurrence);
      updateRow(row, item);
      return row;
    });
    // Its note gone or reworded elsewhere, a rewording stays until finished.
    const editing = [...rows.values()].find((row) => !wanted.includes(row) && isRewording(row));
    if (editing) wanted.push(editing);
    rows = new Map(wanted.map((row) => [row.key, row]));
    // Rows that went are taken out first, so rows that stay don't move (and
    // a text box being typed in keeps its focus).
    const keep = new Set(wanted.map((row) => row.element));
    for (const child of [...list.children]) if (!keep.has(child)) child.remove();
    wanted.forEach((row, index) => {
      if (list.children[index] !== row.element) list.insertBefore(row.element, list.children[index] || null);
    });
  }

  function render() {
    renderStatus();
    renderUndo();
    const items = notes.items;
    renderList(items);
    for (const text of list.querySelectorAll(".notes-text")) fitHeight(text);
    empty.hidden = items.length > 0;
    clearButton.hidden = !items.some((item) => item.done);
  }

  // A rewording kept for its text box goes once the box is left.
  list.addEventListener("focusout", () => setTimeout(render, 0));

  notes.onChange(render);
  render();

  // `focus: false` leaves the new note's box alone: on a phone, focusing it
  // brings the keyboard up over the notes.
  function setOpen(open, { focus = true } = {}) {
    if (open === isOpen) return;
    isOpen = open;
    root.hidden = !open;
    for (const listener of openListeners) listener(open);
    if (open) {
      for (const text of list.querySelectorAll(".notes-text")) fitHeight(text);
      if (focus) input.focus();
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
