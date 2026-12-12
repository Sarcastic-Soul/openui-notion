// npm run demo: the scripted demo, for screen recording.
// Starts the mock Notion and its preview on port 5304, waits for you to open the preview, streams
// the launch plan in, then makes a person's edits one by one so the page reacts on screen.
//
//   npm run demo                 wait 8s, then stream and edit
//   npm run demo -- --wait 0     start right away
//   npm run demo -- --hold       keep running after the last edit (Ctrl+C to stop)
import { parseArgs } from "node:util";
import { EDITS, startScenario } from "./scenario.js";

const { values: a } = parseArgs({
  options: { port: { type: "string" }, wait: { type: "string" }, pause: { type: "string" }, file: { type: "string" }, hold: { type: "boolean" } },
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (s: string) => console.log(`[demo] ${s}`);

const s = await startScenario({ port: Number(a.port ?? process.env.PORT ?? 5304), file: a.file, log: say });
say(`Open ${s.preview} now.`);
await sleep(Number(a.wait ?? 8) * 1000);
say("Streaming the answer into the page…");
await s.stream();
await sleep(2000);
for (const step of EDITS) {
  say(step.say);
  s.mock.userEdit(step.edit(s));
  await sleep(Number(a.pause ?? 3000));
}
say(`Done. ${s.mock.stats.requests} Notion requests, ${s.mock.stats.rateLimited} rate limited, peak ${s.mock.stats.peakPerSecond}/s.`);
if (!a.hold) {
  await s.close();
  process.exit(0);
}
process.on("SIGINT", async () => {
  await s.close();
  process.exit(0);
});
