// SVG to PNG with resvg (a prebuilt native module, no browser). Rendered at 2x for sharp images.
//
// Drawing runs on a worker thread. Loading system fonts (seconds when the font cache is cold)
// and encoding the PNG would otherwise hold up the event loop, and with it the request pacing,
// the polling and the rest of the page, while a chart is drawn in the background.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

const OPTIONS = (scale: number) => ({
  fitTo: { mode: "zoom", value: scale },
  font: { loadSystemFonts: true, defaultFontFamily: "DejaVu Sans" },
  background: "#ffffff",
});

const WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const { Resvg } = require(workerData.resvg);
parentPort.on("message", ({ id, svg, options }) => {
  try {
    const png = new Resvg(svg, options).render().asPng();
    parentPort.postMessage({ id, png });
  } catch (error) {
    parentPort.postMessage({ id, error: String(error && error.message || error) });
  }
});
`;

let worker: Worker | null = null;
let nextId = 0;
const waiting = new Map<number, { resolve(png: Uint8Array): void; reject(error: Error): void }>();

function drawer(): Worker {
  if (worker) return worker;
  const resvg = createRequire(import.meta.url).resolve("@resvg/resvg-js");
  const w = new Worker(WORKER, { eval: true, workerData: { resvg } });
  // Idle between charts it must not keep the process alive (see svgToPng)
  w.unref();
  w.on("message", ({ id, png, error }: { id: number; png?: Uint8Array; error?: string }) => {
    const job = waiting.get(id);
    waiting.delete(id);
    if (!waiting.size) w.unref();
    if (!job) return;
    if (error || !png) job.reject(new Error(error ?? "chart drawing failed"));
    else job.resolve(new Uint8Array(png));
  });
  const fail = (error: Error) => {
    worker = null;
    for (const job of waiting.values()) job.reject(error);
    waiting.clear();
  };
  w.on("error", fail);
  w.on("exit", (code) => code !== 0 && fail(new Error(`chart drawing stopped (exit ${code})`)));
  return (worker = w);
}

export function svgToPng(svg: string, scale = 2): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    const w = drawer();
    // Kept alive while it draws, so a process waiting for the chart doesn't exit first
    w.ref();
    w.postMessage({ id, svg, options: OPTIONS(scale) });
  });
}

export function hashOf(s: string): string {
  return createHash("sha1").update(s).digest("hex").slice(0, 16);
}
