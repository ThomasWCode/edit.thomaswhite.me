# Plan: the editor on a phone

Planned on 6 December 2026 with Tom, who gave the go-ahead to build it the same day. `how-it-works.md` ("Narrow screens") describes the code as built, and "Status" at the end here records how far the build is and where it departs from the plan.

## Why

Tom uses the editor on his phone for everything he does on the computer: Ask Claude, typing into the page, Notes, and Save and Publish. He reported three things wrong there:

- he can't see or review the changes Claude makes;
- only a few lines of the conversation with Claude show at a time;
- everything is cramped, or doesn't appear at all.

## What was measured (6 December 2026)

In the mock editor (`?mock=1`) in Chromium at 360 by 780 CSS pixels, the width of Tom's phone, with the mock Claude changing a page's title:

- **The screen is split three ways.** The top bars take 220 pixels (28%), the page 279 (36%), and the panel with its Hide bar 282 (36%). That is before the browser's own address bar and the keyboard.
- **Ask Claude is clipped, not only small.** Its contents are 409 pixels tall with an empty conversation, and 487 once Claude's changes wait for review, in a box 250 pixels tall that can't be scrolled:
  - `.panel` is capped at `32dvh` at 760 pixels and below (`editor.css`), and `.claude-panel` sets `overflow: hidden`, since beside the page it is a full-height column in which only the conversation scrolls;
  - the heading with **Hide**, the Model and Effort pickers, the Web box and the running cost are above the box's top edge. Focusing the message box made the browser scroll the box by 159 pixels, which a finger can't undo;
  - with changes waiting, the row of Send, Attach and Quote selection starts 8 pixels above the bottom of the screen, so it is cut off, and New conversation is below the screen;
  - the conversation sits at its minimum height of 96 pixels: about four lines.
- **The review exists but is hard to reach.** The "Claude's changes" box with its **Review** button is in that same clipped panel, and nothing outside the panel leads to it but the status line, which is cut short with an ellipsis. Review then opens a dialog 324 pixels wide whose diff is 12-pixel monospace that doesn't wrap: a 282-pixel window onto lines 560 pixels long, scrolled sideways.
- **Every control measured (53) is under 40 pixels tall.** Buttons are 36 pixels, the Hide panel bar 32. The usual minimum for a finger is 44 to 48.
- **One browser test covers a phone** ("on a phone, Drafts on never widens the page, and the top bars and the panel fold away", `tests/e2e/editor.spec.mjs`). It checks the page's width and the two folds. Nothing checks Ask Claude, Notes or a dialog at a phone's size.

Not measured yet, and checked in the stage that changes each:

- The real phone, with Chrome's address bar and the keyboard up. Playwright can't show a keyboard.
- The band from 761 to 1100 pixels, where the panel is capped at `40dvh` under the page. At 1000 by 800 that is 320 pixels, less than Ask Claude's 409, so the same clipping is expected there. It hasn't been measured.
- The Pages drawer, the Save and Publish dialogs, the toolbar over a selected block, and the Markdown editor.

## What Tom decided

Four questions, asked one at a time on 6 December 2026:

1. **Review:** the problem is finding and reaching Review, not the diff itself. Tom did not ask for the change to be shown in the page, or for a different diff.
2. **Layout:** one view at a time. The page has the whole screen; Ask Claude, Notes and the selection panel each open at full height over it, with a bar at the bottom to switch. Tom chose this over a sheet with three heights and over keeping the split.
3. **Use:** all four jobs matter on the phone: asking Claude, typing into the page, Notes, and Save and Publish. So no part of the editor is left as it is.
4. **Selecting a block:** tapping a paragraph, link or image keeps the page in view, ready to type. The bottom bar's selection tab says what is selected, and opens the full panel when tapped. Tom chose this over a strip of quick actions and over opening the panel at once.

## Facts checked (6 December 2026)

- **The keyboard and the layout** (MDN, `<meta name="viewport">`, with its compatibility table):
  - Since Chrome 108 on Android the keyboard resizes only the visual viewport by default. The layout, and so `100dvh`, stays as tall as before, and the keyboard covers its lower part.
  - `interactive-widget=resizes-content` in the viewport `meta` makes the keyboard resize the layout instead, so a column that is `100dvh` tall ends at the keyboard's top.
  - It is supported by Chrome for Android from 108, Samsung Internet from 21 and Firefox for Android from 133. Safari on iOS has it only in a preview release (27.3).
  - Where it isn't supported, the `visualViewport` object's `resize` event is the only signal. Tom's phone is a Galaxy S24 with Chrome, so the `meta` key is enough; an iPhone would need that fallback (see "Left out").
- **The editor's own constraints** (`AGENTS.md`): no framework and no build step; the CSP allows no inline style, so sizes set from a script use `element.style.*`; `claude-panel.js` and `notes-panel.js` are covered by browser tests, not unit tests.

## The design

"Phone" means 760 pixels wide and below, the breakpoint the editor already uses. From 761 to 1100 pixels the panel stays under the page as now, with stage 1's fixes.

### One view at a time

```
PAGE VIEW             CLAUDE VIEW            SELECTION VIEW
+------------------+  +------------------+  +------------------+
| Home v  Undo Save =|  | Home v  Undo Save =|  | Home v  Undo Save =|
+------------------+  +------------------+  +------------------+
|                  |  | Claude's changes |  | Paragraph        |
|                  |  | Home     [Review]|  |                  |
|    the page,     |  |------------------|  | Drafts           |
|    full height   |  | the conversation,|  | [Make this a     |
|                  |  | full height,     |  |  draft]          |
|                  |  | scrolls          |  | ...              |
|                  |  |------------------|  |                  |
|                  |  | [message box    ]|  |                  |
|                  |  | [Send] [Attach] ⋯|  |                  |
+------------------+  +------------------+  +------------------+
| Page  Sel  Claude Notes |  (the same bar under every view)
+------------------+
```

- **The bottom bar** has four tabs: **Page**, the selection tab, **Claude** and **Notes**. It is a `nav` in `index.html`, shown only on a phone.
  - The selection tab reads **Selection**, or the selected block's kind ("Paragraph", "Link", "Image") as the panel's heading does.
  - The Claude tab shows the number of files waiting for review, and that Claude is working while a request runs.
  - The bar hides while the keyboard is up, so it doesn't take a row above the keyboard.
- **One new piece of state**, not four. The editor already holds which of the three panels has the side panel's place (`showSelectionPanel()`, `claudePanel.isOpen`, `notesPanel.isOpen` in `app.js`). The phone adds only "the page or the panel" (`data-phone-view` on `.app`, remembered for the tab as the folds are). So turning the phone on its side, or widening a window past 760 pixels, shows the same panel beside or under the page with nothing to convert.
- **What switches the view by itself:** only Tom's own actions, as with the side panel's fold today (`unfoldSide()`): a tab, **Quote selection**, **Review**. Claude finishing never moves him: the Claude tab's count changes, and a toast says which file changed.
- **The top bar becomes one row:** the open file's name (opening the Pages drawer), **Undo**, **Save** and a **More** menu holding Drafts, Publish, Open live, Discard page changes and the account. The status line keeps one line under it.
  - **Drafts on stays in sight** as a marker in the top row, as the folded bar keeps it today.
  - The ▴ toggle that folds the top bars, and the Hide panel bar, go on a phone: the page view already has the room. The Hide panel bar stays from 761 to 1100 pixels.
  - The Ask Claude and Notes buttons leave the top bar on a phone, since the tabs replace them.

### Reaching the review

Tom's one answer about review was that he can't find or reach it. Three things lead to it, where one clipped button does now:

- **In the Claude view** the "Claude's changes" box is fixed above the conversation and never scrolls away. Its file rows and their **Review** buttons are finger-sized.
- **From any other view** the Claude tab carries the count of files waiting.
- **When Claude finishes** a toast names the file and offers **Review**.

The review dialog itself fills the screen on a phone (stage 3), with Accept, Reject and Close in a row fixed at the bottom.

### Ask Claude at full height

- The heading and **Hide** go on a phone (the tabs do that job).
- **Model, Effort, Web and the cost fold into one line** ("Opus 5.5 · medium · $0.02"), a `details` element that opens to the pickers. It is closed by default wherever the panel is under the page, and open beside the page as now.
- The conversation takes all the height left. The message box and its buttons stay at the bottom, above the keyboard.
- New conversation moves into the folded settings on a phone, so the row of buttons is Send (or Stop, or Continue), Attach and Quote selection.

### Fingers

- Under `@media (pointer: coarse)`, every button, file row, note row, tick box and `summary` is at least 44 pixels tall, with the gaps to match. A mouse keeps today's sizes.
- Dialogs on a phone are the full screen, with the title fixed at the top and the actions at the bottom.
- The Pages drawer keeps its place and gets the taller rows.

## Decided by Claude, for Tom to overrule

- **The diff's lines wrap on a phone.** Tom didn't ask for it, and said the diff isn't the problem. But he hasn't been able to reach the diff, and a 282-pixel window onto 560-pixel lines will be the next complaint. It is two lines of CSS in stage 3. Say if it should stay as it is.
- **No swipe between views.** A sideways swipe inside the page belongs to the page (selecting words, a scrolling table), and a script can't tell the two apart reliably through the frame.
- **The page view is hidden, not removed, behind a panel.** The frame keeps its scroll position and Tom's selection of words, which **Quote selection** needs after he has gone to the Claude view. Whether `display: none` on the frame loses either is tested in all three engines in stage 2; if it does, the page is moved off-screen instead.
- **The mock panel** (`dev/mock-session.js`) starts closed and sits above the bottom bar on a phone. It is never published.

## Left out, with why

- **A phone on its side.** At 780 by 360 the editor is wider than 760 pixels, so it gets the under-the-page layout in 360 pixels of height. It hasn't been tested, and Tom hasn't mentioned it. A later change could treat a short, touch screen as a phone with one shared media query.
- **An iPhone.** The `meta` key isn't in a released Safari. The editor works there as it does now; the keyboard would cover the message box until a `visualViewport` fallback is added.
- **Showing Claude's change in the page**, highlighted or as before and after. Tom didn't choose it.
- **Text of 16 pixels in every box.** Safari on iOS zooms the page when a smaller box takes focus; Chrome on Android doesn't.

## Stages

Each stage is one pull request into `main`, with its tests and its part of `how-it-works.md`. Tom is working live, so each waits for his word before a review is asked for or it is merged. Times are by the clock, from this repository's record of what earlier stages took (a feature on existing code: 20 to 40 minutes to the pull request; a review: about 20; a check on the phone: half as long again as planned).

| Stage | What | To the PR | Review | On the phone | Total |
| --- | --- | --- | --- | --- | --- |
| 1 | Nothing clipped | 25 min | 15 min | 10 min | 50 min |
| 2 | One view at a time | 50 min | 30 min | 20 min | 1 h 40 min |
| 3 | Fingers and dialogs | 30 min | 20 min | 15 min | 1 h 5 min |
| | | | | **All three** | **3 h 35 min** |

### Stage 1: nothing clipped

The smallest change that lets Tom use Ask Claude on the phone, and the part the 761 to 1100 pixel band keeps for good.

- `index.html`: `interactive-widget=resizes-content` in the viewport `meta`.
- `claude-panel.js`, `editor.css`: the settings fold into one line (above), closed where the panel is under the page.
- `editor.css`: under the page, Ask Claude's fixed parts can no longer exceed the panel. The panel takes the height it needs up to the cap, the conversation keeps a useful minimum, and if the parts still don't fit the panel scrolls as a whole instead of clipping.
- Measure the band at 1000 by 800 first, to confirm the clipping expected there.
- **Tests:** a new `tests/e2e/phone.spec.mjs` at 360 by 780 with touch, and a helper that says whether a control can be reached: inside the screen, and the topmost element at its own centre. With Ask Claude open and a change waiting, every control of the panel can be reached, scrolling where the panel scrolls. The same at 1000 by 800.
- **Done when:** on the phone, the pickers, the cost, Review and Send can all be reached with the keyboard up and down.

### Stage 2: one view at a time

- `index.html`: the bottom bar, the More menu, and the top row's order.
- `app.js`: `data-phone-view` and its wiring to the three panels; the tabs' labels and count; the toast when Claude finishes; the bar hidden while the keyboard is up; the ▴ fold retired on a phone.
- `editor.css`: the phone rules rewritten around the views.
- `preview.js`: the toolbar over a selected block (`placeToolbar()`) placed again when the page view returns, and checked to stay inside 360 pixels.
- **Tests:** in `phone.spec.mjs`: each tab shows its view at full height; tapping a paragraph stays on the page and names it in the tab; Review can be reached from the page view in two taps after Claude changes a file; a quote survives the trip to the Claude view; the view is kept over a reload; widening the window to 1200 pixels shows the same panel beside the page. The old phone test in `editor.spec.mjs` is rewritten for the new top row. `npm run test:e2e:all`, since hiding the frame behaves differently between engines.
- **Done when:** on the phone, Tom can ask Claude for a change, review it, type a change of his own, tick a note, and save, without anything cut off.

### Stage 3: fingers and dialogs

- `editor.css`: the 44-pixel minimum under `pointer: coarse`; dialogs as the full screen on a phone, their actions fixed at the bottom; the diff's lines wrapped; the Pages drawer's rows; the Markdown editor's padding.
- `dev/mock-session.js`: the mock panel closed and above the bottom bar on a phone.
- **Tests:** in `phone.spec.mjs`: with touch, every visible control is at least 44 pixels tall in each view and in the Save, Publish and Review dialogs; no dialog is wider than the screen; a long line in the diff wraps.
- **Done when:** Save and Publish can be gone through on the phone, start to finish, against the mock.

## Checking on the phone before a merge

The editor is published from `main`, so a branch can't be opened at `edit.thomaswhite.me`. Instead:

1. `npm run dev` on the computer (it listens on `127.0.0.1:4174`).
2. `adb reverse tcp:4174 tcp:4174`, so the phone's own `127.0.0.1:4174` reaches it.
3. Chrome on the phone opens `http://127.0.0.1:4174/?mock=1`. The mock runs only on a loopback address (`isLoopback()` in `src/editor.js`), and through the reverse the phone's address is one.

That is the real browser, the real keyboard and the real address bar, against the fake GitHub and the mock Claude: no sign-in, no commit and no cost. Screenshots come back with `adb exec-out screencap -p`. Tom's rules for his phone hold: ask before driving the screen when he may be using it, and remove the reverse (`adb reverse --remove tcp:4174`) afterwards.

After the last merge, one live check at `edit.thomaswhite.me` on the phone: a request to Claude (Haiku, a one-word change), its review, a rejection, so nothing is saved.

## Status

- **Stage 1, nothing clipped: built** (6 December 2026). Where it departs from the plan:
  - **The viewport's `interactive-widget=resizes-content` moves to stage 2.** With the page and the panel still sharing the screen, a keyboard that resizes the layout would leave the page about 36 pixels while Tom types into it (424 pixels of layout, less 220 of top bars, 32 of the Hide bar and the panel's 136), where today the keyboard covers the panel instead and leaves the page 204. It belongs with the layout made for it.
  - **Ask Claude's cap under the page is half the screen, not the panel's 40% or 32%.** With the settings folded, its fixed parts and a useful conversation need about 390 pixels at 360 by 780. The selection panel and Notes keep their caps.
  - **The message box is two lines under the page.** It had shrunk to one before, squeezed by the column; left at its four it would have pushed the panel into scrolling.
  - **The fold is a button with `aria-expanded`, not a `details` element.** Beside the page the settings must always show, and a closed `details` hides its contents whatever the width; a button leaves showing and hiding to the stylesheet's own breakpoint.
  - **The line names the web too** when it is on ("Opus 5.5 · Medium · Web · $0.0204"), and its cost carries a "+" when a response had no price here, as the full figure under it says in words.
  - The band at 1000 by 800 wasn't measured before the fix; the new test passes there with it.
- **Stage 2, one view at a time: built** (6 December 2026). Where it departs from the plan:
  - **More is the fold the top bars already had, not a new menu.** The ▴ toggle stays as the **More ▾** button (**Less ▴** while unfolded), and the top bars start folded on a phone. Unfolded, it shows what the plan's menu would have held (Drafts, Publish, the account, and the stage bar with Open live and Discard page changes) as the rows they already were, so nothing moves in the markup, Tab's order holds, and there is no second place for each action. It costs the page's height while unfolded, where a menu would have floated over it.
  - **New conversation stays in Ask Claude's row of buttons.** The plan moved it into the folded settings. At full height the row has the room (the test reaches each of its buttons at 360 pixels), and an action that ends the conversation is better in sight than behind a line that reads as the model and the cost.
  - **The page behind a panel is hidden with `visibility`, not `display`.** A frame that is removed from the layout loses its size, so the page inside would reflow and lose its place, and the words selected in it would be at risk. Hidden, it keeps its size, its place and the selection (the test checks the last two), which is what lets Quote selection work from the Claude view.
  - **The toast shows only when Ask Claude is out of sight**, on any width: in Ask Claude itself the "Claude's changes" box has just appeared above the conversation, and a toast over it would say the same thing twice. Its Review opens the review itself when one file changed, and Ask Claude's list when several did.
  - **The keyboard is told from the window's height**, as the plan didn't say how: at least 120 pixels under the tallest seen at this width, with something to type into focused. The browser's own address bar sliding away should fall under that line (Chrome's is 56 pixels tall). Where a browser doesn't resize the layout for the keyboard (Safari), nothing is detected and the keyboard covers the bar of views, which is harmless.
  - **`preview.js` needed no change**: its `refreshToolbar()` already places the toolbar again, and `setPhoneView()` calls it when the page's view returns. The toolbar stayed inside 360 pixels as it was.
  - **More shows the stage bar only in the page's view.** The stage bar is part of the page's column, which a panel covers, so from a panel's view More unfolds Drafts, Publish and the account, and Open live and Discard page changes are one tap further, on Page.
  - **Checked on the phone** (6 December 2026, Chrome on the Galaxy S24, through the reverse described above, stages 1 and 2 together): the page's view and the three panels at full height; the real keyboard ending the view at its top with the bar of views hidden, in Ask Claude's message box and in a paragraph of the page (about 350 pixels of page left above the keyboard); a request to the mock, the toast with Review from the page's view, the count on Claude's tab, the review opened and rejected; a word typed into the page and undone; the selection's tab reading "Paragraph"; Notes; More; the Pages drawer. Chrome's address bar stayed in place throughout, as expected when the editor's own document doesn't scroll (the page scrolls inside its frame); a long scroll of the page wasn't tried. What it found:
    - Notes still showed its heading and Hide (its own rule came later in the stylesheet than the phone's): fixed, and now in the test.
    - The mock's panel, even folded, sits over Ask Claude's row of buttons; stage 3 moves it.
    - The review's diff scrolls sideways and its dialog floats, as stage 3 expects to change.
- **Stage 3, fingers and dialogs: built** (6 December 2026). Where it departs from the plan:
  - **The mock's panel shows only in the page's view**, as well as starting closed. Above the bottom bar it still sat over Ask Claude's buttons (seen on the phone in stage 2), closed or not; over the page it covers nothing that is pressed.
  - **A note's tick box is pressed by a `label` around it**, a small change to `notes-panel.js` the plan's list of files didn't have. A native tick box can't be given padding, and one drawn 44 pixels square would be out of scale; the label is the 44 pixels, the box inside it a little larger than before.
  - **A `summary` is sized by padding around its line**, not a minimum height, so its marker stays on the line's first row.
  - **The 44 pixels follow the pointer, not the width**, as planned: a touch laptop or a tablet beside the page gets them too, and a narrow window with a mouse doesn't.
  - Dialogs keep one row of actions, wrapped where they don't fit; none needed a second layout.
