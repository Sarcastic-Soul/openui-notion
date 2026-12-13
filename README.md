# OpenUI for Notion

**Demo video (1 min): https://youtu.be/oXWQEF2uRt8**

A model's OpenUI Lang answer, written into a Notion page as real Notion blocks while it streams, and kept live: tick a to-do or type into an input in Notion and the page updates itself.

![The launch plan streaming in, then a person ticking to-dos, moving the slider and submitting the form](docs/demo.gif)

The GIF shows the local preview of the mock Notion API (see [Testing without Notion](#testing-without-notion)). In a real workspace the same blocks show up in Notion itself.

## What it does

- **Streams native blocks.** Headings, text, callouts, toggles, to-dos, tables, column layouts, code, dividers, images, bookmarks and charts. Blocks show up in order while the answer is still coming in.
- **Charts are images.** Bar, line, area, radar, pie, radial, stacked and scatter charts are drawn to PNG and uploaded with Notion's file upload API, with a "Data" toggle holding the numbers as a table. The upload runs in the background: the blocks after a chart keep streaming in, and the image is put in its place when the upload is done.
- **Stays live.** To-dos act as checkboxes, radio buttons, selects and buttons. Callouts with an icon act as text inputs (✏️ text, ✉️ email, 📝 long text, 🎚️ slider, 📅 date). Table cells can be edited. The renderer polls those blocks, updates `$state` and form values, and rewrites only the blocks that depend on them. Ticks count at once; typed text counts once it has stopped changing (see below).
- **Stays under Notion's rate limit.** One write queue for the page, at most 3 requests per second, with `Retry-After` handling. Text that grows over 20 chunks gets written once or twice, not 20 times. Each OpenUI element keeps the same Notion block id for its whole life.
- **No rebuilds while streaming.** The statement still being written is held back until it is complete, and row layouts wait for their children, so a block is never written as one type and then replaced by another (a paragraph that turns into a heading, a single item that becomes a column). Streaming `all-components` went from 107 requests with 4 rebuilds to 65 requests with none.
- **Edits patch the page in place.** In edit mode the model answers a follow-up with only the statements it changed. The renderer merges them into the current program with lang-core's `mergeStatements` and rewrites only the blocks that changed; everything else keeps its block and id.
- **Same prompt as the web.** It uses the 82 components of the standard `openuiLibrary` with the same prop schemas, so a backend's system prompt works unchanged. Every language feature (state, bindings, forms, validation, actions, `Query`, `Mutation`) comes from `createRendererRuntime` in `@openuidev/lang-core`.

| Streaming | Ticking to-dos | Slider | Validation | Patched in place after submit |
| --- | --- | --- | --- | --- |
| ![](docs/screenshots/02-streaming-chart.png) | ![](docs/screenshots/04-ticked.png) | ![](docs/screenshots/05-slider.png) | ![](docs/screenshots/06-validation.png) | ![](docs/screenshots/07-patched-top.png) ![](docs/screenshots/07-patched-form.png) |

Full pages: [the demo](docs/screenshots/03-done-full.png), [all 82 components](docs/screenshots/08-all-components.png), [a real model answer](docs/screenshots/09-live-model-answer.png).

## Install

Needs Node 20.12 or newer (the CLI reads `.env` with `process.loadEnvFile`).

```bash
git clone https://github.com/Sarcastic-Soul/openui-notion.git
cd openui-notion
npm install
npm run build
npm link        # optional: puts `openui-notion` on your PATH
```

Without `npm link`, use `node dist/cli.js` wherever this README says `openui-notion`.

Or install it into another project straight from GitHub (npm 12 needs `--allow-git` for GitHub packages; it isn't on the npm registry):

```bash
npm install --allow-git=root github:Sarcastic-Soul/openui-notion
npx openui-notion --mock --replay launch-plan
```

## Use it with your Notion

These steps need your Notion account, so you do them yourself. The tool never asks for or creates a token.

1. **Create an internal integration.** Go to <https://www.notion.so/profile/integrations>, click **New integration**, pick your workspace, keep the type **Internal**, and save. Under **Capabilities**, keep **Read content**, **Update content** and **Insert content** turned on. Copy the **Internal Integration Secret**.
2. **Share a page with it.** Open the Notion page you want answers in, click the **•••** menu at the top right, choose **Connections** (or **Add connections**), and pick your integration.
3. **Put the token in an env file.** In the folder you run the command from, copy `.env.example` to `.env` and fill in the token:

   ```bash
   NOTION_TOKEN=paste-the-secret-here
   ```

   `.env` files are in `.gitignore`. A `NOTION_TOKEN` already set in the environment works too, and `--env-file` points to another file.
4. **Run the one-command live test** (no model, so no other key needed). Copy the page link from Notion (**•••** → **Copy link**):

   ```bash
   openui-notion --page "https://www.notion.so/Your-Page-0123456789abcdef0123456789abcdef" --replay launch-plan
   ```

   A sub-page called "launch-plan" appears under your page and fills in over about 10 seconds. Leave the command running and tick a to-do, type a number into the budget slider callout, or fill in the form and tick "Join the beta". The page updates within a few seconds. Press Ctrl+C to stop.

To ask a model instead of replaying a saved answer, also set `THESYS_API_KEY` (an OpenUI Gateway key from <https://www.thesys.dev>) in the same `.env` or the environment:

```bash
openui-notion --page <page link> --prompt "A weekly team standup page with action items and a chart of tickets closed" --follow-ups
```

With `--follow-ups`, ticking a button that sends a message (`@ToAssistant`) asks the model again in edit mode, and its patch updates the same page in place.

## Usage

```bash
openui-notion --page <id|url> --prompt "<what to build>"   # ask a model (OpenUI Gateway)
openui-notion --page <id|url> --replay <file.oui>          # stream a saved program
openui-notion --mock --replay launch-plan                  # local mock Notion + preview page
```

Useful options (all of them: `openui-notion --help`):

| Option | What it does |
| --- | --- |
| `--append` | Render into the page itself, after what it holds. Default: a new sub-page. |
| `--save <file>` | Save the model's answer as a `.oui` file for replay. |
| `--tools <module>` | A JS module whose exported async functions are the tools for `Query()` and `Mutation()`. See `examples/tools.mjs`. |
| `--follow-ups` | With `--prompt`: a ticked `@ToAssistant` button asks the model again in edit mode; the patch is merged into the page in place. Add `--new-turns` to write each answer below the last instead. |
| `--patch <file>` | With `--replay`: answer the first `@ToAssistant` click with a saved patch, for example `--replay launch-plan --patch launch-plan.patch`. |
| `--notion-version <v>` | The `Notion-Version` header. Default `2026-03-11`, the first version where appending takes `position`; older versions get the flat `after` id instead. |
| `--poll <ms>` | How often editable blocks are read back (default 2500). |
| `--settle <ms>` | How long typed text must stay the same before it counts (default 1500). Ticks count at once. |
| `--rps <n>` | Requests per second (default 3). |
| `--charts text` | Unicode bar charts in a code block instead of uploaded images. |
| `--no-watch` | Exit when the stream ends. With `--mock` the mock and its preview stop too, so leave it off to look at the page. |

Bundled examples (use the name with `--replay`): `launch-plan` (and its patch `launch-plan.patch`), `all-components`, `team-dashboard` (needs `--tools examples/tools.mjs`), `live-standup` (a real model answer saved with `--save`).

### As a library

```ts
import { ClientApi, NotionRenderer, systemPrompt, replayChunks } from "openui-notion";

const api = new ClientApi({ auth: process.env.NOTION_TOKEN! }); // rate limited to 3 requests/s
const renderer = new NotionRenderer({
  api,
  pageId: "0123456789abcdef0123456789abcdef",
  toolProvider: { list_tickets: async (args) => ({ rows: [] }) },
  onAction: (event) => console.log(event.type, event.humanFriendlyMessage, event.formState),
});

// Feed it the response text as it streams (this is what renderer.stream() does)
await renderer.stream(replayChunks(program));
await renderer.idle();   // every write has reached Notion
renderer.watch(2500);    // poll for the user's edits

// A follow-up in edit mode: merge the model's patch and update the page in place
await renderer.streamPatch(patchChunks);   // or renderer.applyPatch(patchText)
console.log(renderer.program);              // the merged program, to send with the next request
```

`systemPrompt()` returns the same prompt `openuiLibrary.prompt()` gives, for your model call; `systemPrompt({ editMode: true })` adds the edit-mode section.

## How it maps to Notion

Notion has no buttons, inputs or sliders, so interactive components use blocks a person can change in Notion:

- **To-dos** are choices and buttons. A button is a to-do labelled "↵ tick to run": tick it, the action runs, and the renderer unticks it again. A link button (`@OpenUrl`) has a real link on its label.
- **Callouts with an icon** are text inputs. Type into the callout. Notion has no placeholders, so the placeholder is written as gray italic text; the renderer drops it from what it reads, also when you type before, after or in the middle of it instead of replacing it.
- **Typed text is taken once it settles.** Notion doesn't say when someone has finished typing, and a poll can land mid-word (`ada@e`, the `7` of `75`). So a changed input or table cell counts only when it reads the same on two polls at least 1.5 seconds apart (`--settle`). Until then the renderer doesn't touch that block, so your next keystrokes land where you expect. Ticking any to-do counts as done typing: text typed just before the tick is taken right away, so "fill in the form, tick Submit" works in one go.
- **Date pickers** are callouts where you type `@` and pick a date (a Notion date mention).
- **Editable tables** are Notion tables: edit a cell, then tick "Save changes".

Notion draws a ticked to-do struck through and gray. For checkboxes and buttons that reads naturally; for a selected radio, select or chip option it means "selected", not "done".

### Every component

| Component | Notion blocks | Notes and fallbacks |
| --- | --- | --- |
| **Layout** | | |
| Stack | children in order; `row` → column list | Rows wrap at 3–4 columns (`wrap`). A row inside a column is drawn top to bottom, since Notion columns can't nest. |
| Tabs | a toggle heading 3 per tab | Notion has no tabs. All tabs are visible, each one collapsible. |
| TabItem | toggle (when alone) | |
| Accordion | toggles | |
| AccordionItem | toggle | |
| Steps | numbered list | Bold title, details on the next line. |
| StepsItem | (read by Steps) | Alone: a numbered list item. |
| Carousel | column list, one column per slide | |
| Separator | divider | Vertical separators are dropped. |
| Modal | callout 🪟 with a "Close" to-do | Shown while `open` is true; ticking Close sets it to false. |
| **Content** | | |
| Card | its children (in a row: one column each) | Notion has no card container. |
| CardHeader | heading 2 + gray subtitle | |
| TextContent | paragraph; `large-heavy` → heading 2, `large` → heading 3 | Inline markdown becomes rich text. |
| MarkDownRenderer | headings, lists, quotes, code, tables, equations… | `card`/`sunk` variants are wrapped in a gray callout. |
| Callout | callout with variant color and icon | Hidden while a bound `visible` is false. |
| TextCallout | callout | |
| Image, ImageBlock | image (external URL) | A non-URL source becomes its alt text in italics. |
| ImageGallery | column list of images, 3 per row | |
| CodeBlock | code | Language names mapped to Notion's list, else "plain text". |
| InlineHeader | heading 3 + gray subtitle | |
| **Tables** | | |
| Table | table with a bold header row | Column-oriented data turned into rows. Button cells become a "Row actions" toggle. |
| Col | (read by Table) | Alone: a one-column table. |
| EditableTable | table + "Save changes" to-do | Edited cells are read back; numbers and selects are converted. Saving triggers "Save Changes" like the web. |
| **Charts** | | |
| BarChart, LineChart, AreaChart, RadarChart, HorizontalBarChart | PNG image (file upload) + "Data" toggle with a table | `--charts text`: Unicode bars in a code block. |
| PieChart, RadialChart, SingleStackedBarChart | PNG image + data table | Donut and semicircle variants supported. |
| ScatterChart | PNG image + data table | Point size from `z`. |
| Series, Slice, ScatterSeries, Point | (data read by the chart) | |
| **Forms** | | |
| Form | its fields, then its buttons | Validation rules run before a primary button's action. |
| FormControl | bold label, input, gray hint | |
| Label | bold paragraph | |
| Input | callout ✏️ (✉️ email, 🔢 number, 🔗 url, 🔒 password) | A password typed in Notion is visible to anyone with the page. |
| TextArea | callout 📝 | |
| Select | a to-do per option, one at a time | |
| SelectItem | (read by Select) | |
| DatePicker | callout 📅 with a date mention | Ranges use a date mention with an end date. |
| Slider | callout 🎚️ "label: **value** ▰▰▱▱ min–max" | Type a number into it; it is clamped and snapped to the step. |
| CheckBoxGroup, SwitchGroup | a to-do per item | |
| CheckBoxItem, SwitchItem | (read by the group) | |
| RadioGroup | a to-do per item, one at a time | |
| RadioItem | (read by RadioGroup) | |
| Chips, OptionCards | a to-do per option (single or multiple) | |
| ChipItem, OptionCard | (read by the group) | |
| **Buttons** | | |
| Button | to-do "label ↵ tick to run" | Unticks itself after running. `@OpenUrl` buttons link their label. |
| Buttons | the buttons in order | |
| IconButton | to-do with the icon as emoji | |
| **Data display** | | |
| TagBlock | paragraph of colored inline tags | |
| Tag | colored inline code text | |
| Icon | emoji | Lucide icon names mapped to emoji, with a fallback. |
| EntityList | table | |
| ListBlock | numbered or bulleted list | Item actions become an "Open" to-do. |
| ListItem | list item | |
| **Cards** | | |
| SnippetCardBlock, OverviewCardBlock, ContextCardBlock, CompositeCardBlock, VisualCardBlock | gray callouts in a column list (3 per row, composite 2) | The card's IconText icon becomes the callout icon. A card action becomes an "Open" to-do. |
| SnippetCardItem, OverviewCardItem, ContextCardItem, CompositeCardItem, VisualCardItem | gray callout | |
| Text, BoldText, IconText, ImageText, ImageTextLarge | rich text inside the card | `ImageTextLarge` adds an image block. |
| MetricIndicatorInline | bold value + ▲/▼ trend in green/red | |
| MetricIndicatorWithStrikethrough | bold value + struck-through old value | |

## Conformance

The OpenUI 1.0 conformance fixtures (`spec/fixtures/1.0` from the OpenUI repo, copied into `test/fixtures/openui-1.0`) run through this renderer.

- **Program cases:** each program is rendered into a page of the mock Notion API by `NotionRenderer` (no Notion write may fail), then the runtime's output after that render (tree, errors, state) is compared with `expected.json`. These compare lang-core's results, not the Notion blocks. Editing cases go through the product's edit flow: render `input.oui`, then `renderer.applyPatch(patch.oui)`.
- **Interaction cases:** these are compared from Notion. A click is a person ticking the button's to-do, typing is a person editing the input's callout, the renderer picks both up by polling, and the host events and final state are compared.

| Area | Cases | Passing |
| --- | --- | --- |
| Program cases (grammar, entry, streaming, evaluation, state, editing, errors, actions) | 59 | 59 |
| Interaction cases (`interactions.json`) | 12 | 12 |
| **Total** | **71** | **71** |

Each run writes its results to `reports/conformance.json` (not tracked in git).

## Testing without Notion

Everything here is tested against a strict local mock of the Notion API (`src/mock/server.ts`). It checks request shapes the way Notion does (block schemas, 2000-character text, 100 children per request, two levels of nesting, table widths, column rules, file upload states, the `Notion-Version` header) and enforces the rate limit with `429` and `Retry-After`. It also serves a Notion-style preview page that you can click and type in.

```bash
npm run mock                                   # mock API + preview on http://127.0.0.1:5304/preview/
openui-notion --mock --replay launch-plan      # mock + preview + stream, in one command
npm run demo                                   # scripted demo for screen recording (see below)
```

`npm run demo` starts the mock on port 5304 (`--port` or `PORT` to change it), waits 8 seconds for you to open <http://127.0.0.1:5304/preview/>, streams the launch plan in, then makes a person's edits one at a time (ticks, slider, an empty submit, then a filled one). After the submit, the saved patch `examples/launch-plan.patch.oui` is merged in, the way `--follow-ups` applies a model's edit: the intro callout and one to-do are rewritten in place and the form is replaced by one line, while every other block stays as it was.

The same without the script: `openui-notion --mock --replay launch-plan --patch launch-plan.patch`, then fill in the form in the preview and tick "Join the beta".

### Tests

```bash
npm run typecheck
npm test               # 129 tests: unit, conformance, end to end against the mock
npm run screenshots    # docs/screenshots/*.png and docs/demo.gif (needs ffmpeg)
```

`npm run screenshots` uses Playwright's Chromium (`npx playwright install chromium` once), or any Chrome you point to: `CHROME_PATH=/usr/bin/google-chrome npm run screenshots`. `PORT` sets the port (default 5304).

- **Unit:** rich text limits, markdown to blocks, the rate limiter (pacing, `Retry-After`, retries), charts, the vendored library (its spec, JSON schema and prompt equal `openuiLibrary`'s).
- **Block sync:** order, in-place updates, coalescing, inserts in the middle, type and table-width changes, 230 blocks over several requests, blocks deleted by the user, append results that don't match the request (the parent is read again and ids matched; blocks that weren't created are written again), and `Notion-Version` handling (`position` from 2026-03-11, `after` before).
- **End to end:** the demo streamed at the real limit (no 429s, peak ≤3/s, same page as a one-shot write), recovery from 429s, chart upload, all 82 components without a Notion error, and the live loop: ticks, two ticks in one poll, slider, required fields, form submit with `formState`, `@OpenUrl`, edited table cells, a `Query` that reruns when a ticked option changes its input, placeholders a person types next to, edit-mode patches (only changed blocks rewritten, state kept, "Updating…" hint while streaming), a chart whose data changed (uploaded again, same image block updated), slow chart uploads (later blocks keep coming, the image lands in its place, also inside a column), and polls that land mid-typing (half an email address or slider value is not taken and the block isn't rewritten under the cursor; a tick takes typed text at once).

## Limits

- **Polling, not webhooks.** Notion webhooks need a public HTTPS URL, and `page.content_updated` events come in batches about a minute apart. Polling reads only the parents of editable blocks, once every 2.5 seconds by default, inside the same 3-requests-per-second budget as the writes.
- **No moving blocks.** The Notion API can't move a block, so when an element changes type or moves before a sibling, its block is deleted and written again.
- **Tables can't change width.** A table that gains a column is written again.
- **Deleted blocks come back.** If you delete one of the renderer's blocks in Notion, it is written again at the next update of that element.
- **Passwords aren't hidden.** Notion has no password field.
- **Selected options look done.** Notion strikes through every ticked to-do, including a selected radio or select option.
- **Patches apply when complete.** An edit-mode patch is merged once it has finished streaming, as the spec asks; a half-written patch could drop statements its unfinished `root` doesn't reach yet. Meanwhile a gray "⏳ Updating this page…" callout sits at the top of the page.
- **Blocks appear one statement late.** A statement is written when the next one starts, so text doesn't grow letter by letter inside a block.
- **Images need public URLs.** Image components use external URLs; only charts are uploaded.

## Project layout

```text
src/
  renderer.ts          NotionRenderer: runtime → virtual blocks → BlockSync; watch() and polling
  library/             the 82 standard components (schemas vendored from react-ui) + Notion mappers
  components/          mappers per group: layout, content, tables, charts, forms, cards
  render/              virtual blocks, markdown → blocks, map context (state, forms, actions)
  notion/              Notion client (rate limited fetch), block sync and write queue, rich text
  charts/              SVG chart drawing and PNG output
  stream/              OpenUI Gateway streaming and replay
  mock/server.ts       strict mock of the Notion API + preview server
  cli.ts               the openui-notion command
preview/               the Notion-style preview page
examples/              .oui programs and an example tools module
scripts/               vendor-library, demo, screenshots
test/                  unit, sync, conformance and end-to-end tests
```

## License

MIT
