# Notes for agents working on openui-notion

Renders OpenUI Lang into Notion pages as native blocks, streaming and live. Read README.md first.

## Commands

- `npm run typecheck`, `npm test` (vitest, one worker), `npm run build` (tsc to `dist/`).
- `npm run test:conformance` writes `reports/conformance.json` (gitignored).
- `npm run screenshots` needs `ffmpeg` and Playwright's Chromium, or `CHROME_PATH=/usr/bin/google-chrome`; port from `PORT` (default 5304).
- `npm run vendor` regenerates `src/library/schemas.ts` from `@openuidev/react-ui`. Do not edit that file by hand.

## How it fits together

1. `NotionRenderer` (src/renderer.ts) runs `createRendererRuntime` from `@openuidev/lang-core`. All language behavior (parsing, state, forms, validation, actions, Query/Mutation) comes from there. Do not reimplement it.
2. Each render pass maps the element tree to virtual blocks (`VBlock`, src/render/vblock.ts) through the mappers in `src/components/`. A mapper has `blocks()` and/or `inline()`. Keys must be stable: they come from statement ids (`MapContext.blocks`), so the same element keeps the same Notion block.
3. `BlockSync` (src/notion/sync.ts) diffs virtual blocks by key and queues create/update/delete ops. Ops read the latest data when they run, which is how updates coalesce. Notion can't move blocks; a moved or retyped block is deleted and created again.
4. Editable blocks carry a `control` (check, press, text, date, table). `poll()` lists their parents' children and calls the control's handler when the user changed something; handlers write state through the runtime, which schedules a new render. Ticks and dates are taken at once; typed text (inputs, table cells) only once it reads the same on two polls `settleMs` apart (or a tick arrives in the same poll), and updates to a block being typed in wait until then. Chart uploads run in the background; a chart block is created when its upload is done, after its previous sibling.
5. Edit mode: `applyPatch()`/`streamPatch()` merge a patch with lang-core `mergeStatements` and re-render; keys from statement ids make BlockSync rewrite only what changed.
6. All requests go through `rateLimitedFetch` (src/notion/limiter.ts): one queue, 3 req/s, Retry-After on 429.

## Rules

- The mock (`src/mock/server.ts`) is strict on purpose. If a Notion request fails there, fix the request, not the mock, unless the mock is wrong about Notion's API.
- Keep the 82 standard components and their schemas identical to `openuiLibrary` (test/library.test.ts checks this).
- Never print, log or commit tokens. `NOTION_TOKEN` and `THESYS_API_KEY` come from the environment or a gitignored `.env` (see `.env.example`), loaded in the CLI process only.
- Notion-Version defaults to 2026-03-11 (`position` on append). Keep the mock's version rules in step with developers.notion.com.
- Nothing in the repo may point to folders outside it.
- Scratch files go in `.scratch/` (gitignored), not `/tmp`.
- Icons in the preview are emoji, as in Notion. No icon libraries.
