/// <reference lib="dom" />
// npm run screenshots: drives the preview with Playwright and saves
// docs/screenshots/*.png and docs/demo.gif: the answer streaming in, then a person's edits
// made in the preview page (ticks, typing, a date), each read back by the renderer.
//
//   PORT=5304 CHROME_PATH=/usr/bin/google-chrome npm run screenshots   (both optional)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium, type Page } from "playwright";
import { ROOT, startScenario } from "./scenario.js";

const OUT = path.join(ROOT, "docs/screenshots");
const SCRATCH = path.join(ROOT, ".scratch/video");
fs.mkdirSync(OUT, { recursive: true });
fs.rmSync(SCRATCH, { recursive: true, force: true });
fs.mkdirSync(SCRATCH, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (s: string) => console.log(`[screenshots] ${s}`);

const s = await startScenario({ port: Number(process.env.PORT ?? 5304), chunk: 24, delay: 40, poll: 700, log });
// Playwright's own Chromium (`npx playwright install chromium`), or any Chrome via CHROME_PATH
const browser = await chromium.launch(
  process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] } : {},
);
try {
  const context = await browser.newContext({ viewport: { width: 1100, height: 820 }, recordVideo: { dir: SCRATCH, size: { width: 1100, height: 820 } } });
  const page = await context.newPage();
  await page.goto(s.preview);
  await sleep(800);

  // 1. Streaming
  const streaming = s.stream();
  await page.waitForSelector(".callout", { timeout: 20_000 });
  await page.screenshot({ path: path.join(OUT, "01-streaming.png") });
  log("01-streaming.png");
  await page.waitForSelector("img", { timeout: 30_000 });
  await sleep(300);
  await page.screenshot({ path: path.join(OUT, "02-streaming-chart.png") });
  log("02-streaming-chart.png");
  await streaming;
  await sleep(1200);
  await page.screenshot({ path: path.join(OUT, "03-done-full.png"), fullPage: true });
  log("03-done-full.png");

  // 2. Ticking to-dos: $done changes, the progress line is rewritten
  const todo = (label: string) => page.locator(".todo", { hasText: label }).first().locator(".box");
  await todo("Write the README").click();
  await sleep(500);
  await todo("Test against the mock").click();
  await waitText(page, "2 of 4");
  await shotOf(page, ".todo", "Write the README", "04-ticked.png", 420);

  // 3. Typing into the slider's callout: $budget changes, the spend line follows
  await typeInto(page, "Ad budget", "Ad budget (k$): 80");
  await waitText(page, "$80000 (over plan)");
  await shotOf(page, ".callout", "Ad budget", "05-slider.png", 260);

  // 4. Submitting an empty form: the rules run first, errors show under the inputs
  await todo("Join the beta").click();
  await waitText(page, "This field is required");
  await shotOf(page, ".callout", "Your name", "06-validation.png", 520, -60);

  // 5. Filling it in and submitting: the event goes to the host
  await typeInto(page, "Your name", "Ada Lovelace");
  await typeInto(page, "you@example.com", "ada@example.com");
  // The calendar is the browser's own popup; set the value it would give
  await page.locator("input.datepick").first().evaluate((el: HTMLInputElement) => {
    el.value = "2027-01-04";
    el.dispatchEvent(new Event("change"));
  });
  await sleep(2000);
  await todo("Join the beta").click();
  await waitFor(() => s.events.length > 0, 10_000);
  await s.replied();
  await waitText(page, "Signed up.");
  await sleep(800);
  await shotOf(page, ".callout", "on the beta list", "07-patched-top.png", 300, -20);
  await shotOf(page, ".block", "Signed up.", "07-patched-form.png", 260, -200);
  log(`event sent to the host: ${JSON.stringify(s.events[0])}`);
  await sleep(800);

  await context.close();
  // The recording, as a small GIF for the README
  const video = fs.readdirSync(SCRATCH).find((f) => f.endsWith(".webm"));
  if (video) {
    const src = path.join(SCRATCH, video);
    const gif = path.join(ROOT, "docs/demo.gif");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", src, "-vf", "fps=8,scale=760:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=bayer", gif]);
    log(`docs/demo.gif (${Math.round(fs.statSync(gif).size / 1024)} KB)`);
  }

  // Whole pages: all 82 components, and a real model answer saved with --save
  await s.close();
  for (const [file, png] of [
    ["all-components.oui", "08-all-components.png"],
    ["live-standup.oui", "09-live-model-answer.png"],
  ]) {
    const one = await startScenario({ port: Number(process.env.PORT ?? 5304), file: path.join(ROOT, "examples", file), chunk: 400, delay: 0 });
    await one.stream();
    const p2 = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    await p2.goto(one.preview + "?open=1");
    await sleep(2500);
    await p2.screenshot({ path: path.join(OUT, png), fullPage: true });
    log(png);
    await p2.close();
    await one.close();
  }
} finally {
  await browser.close();
  await s.close();
  fs.rmSync(SCRATCH, { recursive: true, force: true });
}

async function typeInto(page: Page, hasText: string, value: string) {
  const box = page.locator(".callout.editable", { hasText }).first().locator("[contenteditable]");
  await box.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.type(value, { delay: 25 });
  await page.keyboard.press("Enter");
  await sleep(1500);
}

async function waitText(page: Page, text: string) {
  await page.waitForFunction((t) => document.body.innerText.includes(t), text, { timeout: 15_000 });
  await sleep(400);
}

async function waitFor(check: () => boolean, ms: number) {
  const t0 = Date.now();
  while (!check() && Date.now() - t0 < ms) await sleep(100);
}

/** A screenshot of the page around the first element matching selector + text. */
async function shotOf(page: Page, selector: string, hasText: string, file: string, height: number, offset = -20) {
  // The preview redraws when the page changes, so find, scroll and measure in one step
  const y = await page.evaluate(
    ([sel, text]) => {
      const el = [...document.querySelectorAll(sel)].find((e) => e.textContent?.includes(text));
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      return el.getBoundingClientRect().top;
    },
    [selector, hasText],
  );
  if (y === null) throw new Error(`${selector} with "${hasText}" not found`);
  await sleep(150);
  await page.screenshot({ path: path.join(OUT, file), clip: { x: 150, y: Math.max(0, y + offset), width: 800, height } });
  log(file);
}
