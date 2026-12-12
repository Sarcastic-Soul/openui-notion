// Draws OpenUI charts as static SVG for Notion image blocks. Notion images are not interactive,
// so each chart image ships with a legend (2+ series) and, by default, a data table beside it.
// Marks follow simple rules: thin bars with rounded data ends, 2px lines, recessive grid,
// a fixed categorical order, and text in text colors (never the series color).

export type ChartKind =
  | "bar"
  | "hbar"
  | "line"
  | "area"
  | "radar"
  | "pie"
  | "radial"
  | "stacked1d"
  | "scatter";

export interface ChartSeries {
  name: string;
  values: (number | null)[];
}

export interface ChartSpec {
  kind: ChartKind;
  labels: string[];
  series: ChartSeries[];
  /** bar/hbar: "grouped" | "stacked"; line/area: "linear" | "natural" | "step"; pie: "pie" | "donut" */
  variant?: string;
  appearance?: string;
  xLabel?: string;
  yLabel?: string;
  /** scatter: one entry per dataset */
  points?: { name: string; points: { x: number; y: number; z?: number }[] }[];
}

/** Categorical slots in fixed order (validated light palette). */
export const SERIES = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const TEXT = "#37352f";
const MUTED = "#787774";
const GRID = "#e9e9e7";
const SURFACE = "#ffffff";
const FONT = "'Segoe UI', Helvetica, Arial, 'Liberation Sans', 'DejaVu Sans', sans-serif";

const W = 720;
const H = 380;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const color = (i: number) => SERIES[i % SERIES.length];

function compact(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e9) return `${+(v / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `${+(v / 1e6).toFixed(1)}M`;
  if (a >= 1e4) return `${+(v / 1e3).toFixed(1)}K`;
  return Number.isInteger(v) ? v.toLocaleString("en-US") : String(+v.toFixed(2));
}

/** Clean axis ticks from 0 (or the minimum) to a rounded maximum. */
function ticks(min: number, max: number, count = 5): number[] {
  const lo = Math.min(0, min);
  const hi = max <= lo ? lo + 1 : max;
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.floor(lo / step) * step; v <= hi + step * 0.999; v += step) out.push(+v.toFixed(10));
  return out;
}

function text(x: number, y: number, s: string, opts: { size?: number; fill?: string; anchor?: string; weight?: number; rotate?: number } = {}) {
  const t = opts.rotate ? ` transform="rotate(${opts.rotate} ${x} ${y})"` : "";
  return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-size="${opts.size ?? 12}" fill="${opts.fill ?? MUTED}" text-anchor="${opts.anchor ?? "start"}" font-weight="${opts.weight ?? 400}"${t}>${esc(s)}</text>`;
}

function truncate(s: string, max: number) {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function legend(names: string[], y: number): string {
  if (names.length < 2) return "";
  let x = 0;
  const items = names.map((n, i) => {
    const label = truncate(n, 22);
    const item = `<rect x="${x}" y="${y - 9}" width="10" height="10" rx="2" fill="${color(i)}"/>${text(x + 15, y, label, { fill: TEXT })}`;
    x += 15 + label.length * 7 + 18;
    return item;
  });
  return `<g transform="translate(${Math.max(16, (W - x) / 2)},0)">${items.join("")}</g>`;
}

/** A bar with a 4px rounded data end and a square base. */
function bar(x: number, y: number, w: number, h: number, fill: string, horizontal: boolean, positive: boolean): string {
  if (w <= 0 || h <= 0) return "";
  const r = Math.min(4, (horizontal ? h : w) / 2, horizontal ? w : h);
  let d: string;
  if (!horizontal && positive)
    d = `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  else if (!horizontal)
    d = `M${x},${y}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w - r}Q${x + w},${y + h} ${x + w},${y + h - r}V${y}Z`;
  else if (positive) d = `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z`;
  else d = `M${x + w},${y}H${x + r}Q${x},${y} ${x},${y + r}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w}Z`;
  return `<path d="${d}" fill="${fill}"/>`;
}

function frame(body: string, extraHeight = 0): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H + extraHeight}" viewBox="0 0 ${W} ${H + extraHeight}" font-family="${FONT}"><rect width="100%" height="100%" fill="${SURFACE}"/>${body}</svg>`;
}

function cartesian(spec: ChartSpec): string {
  const horizontal = spec.kind === "hbar";
  const stacked = spec.variant === "stacked";
  const series = spec.series.length ? spec.series : [{ name: "", values: [] }];
  const labels = spec.labels;
  const n = labels.length;
  const totals = labels.map((_, i) => series.reduce((s, se) => s + Math.max(0, num(se.values[i])), 0));
  const negTotals = labels.map((_, i) => series.reduce((s, se) => s + Math.min(0, num(se.values[i])), 0));
  const all = series.flatMap((s) => s.values.map(num));
  const maxV = stacked && spec.kind !== "line" ? Math.max(0, ...totals) : Math.max(0, ...all);
  const minV = stacked && spec.kind !== "line" ? Math.min(0, ...negTotals) : Math.min(0, ...all);
  const tk = ticks(minV, maxV);
  const lo = tk[0];
  const hi = tk[tk.length - 1];
  const legendH = series.length > 1 ? 30 : 0;
  const left = horizontal ? Math.min(160, 16 + Math.max(...labels.map((l) => Math.min(l.length, 20))) * 7) : 64;
  const top = 16 + legendH;
  const bottom = H - (spec.xLabel ? 54 : 40);
  const right = W - 20;
  const out: string[] = [legend(series.map((s) => s.name), 20)];
  const valuePos = (v: number) =>
    horizontal ? left + ((v - lo) / (hi - lo)) * (right - left) : bottom - ((v - lo) / (hi - lo)) * (bottom - top);

  // Grid and value axis
  for (const t of tk) {
    const p = valuePos(t);
    if (horizontal) {
      out.push(`<line x1="${p}" y1="${top}" x2="${p}" y2="${bottom}" stroke="${GRID}" stroke-width="1"/>`);
      out.push(text(p, bottom + 18, compact(t), { anchor: "middle" }));
    } else {
      out.push(`<line x1="${left}" y1="${p}" x2="${right}" y2="${p}" stroke="${GRID}" stroke-width="1"/>`);
      out.push(text(left - 8, p + 4, compact(t), { anchor: "end" }));
    }
  }
  const zero = valuePos(Math.max(lo, Math.min(hi, 0)));
  const band = ((horizontal ? bottom - top : right - left) / Math.max(n, 1));
  const step = Math.max(1, Math.ceil(n / (horizontal ? 14 : 12)));
  labels.forEach((l, i) => {
    if (i % step) return;
    const c = (horizontal ? top : left) + band * (i + 0.5);
    if (horizontal) out.push(text(left - 8, c + 4, truncate(l, 20), { anchor: "end", fill: TEXT }));
    else out.push(text(c, bottom + 18, truncate(l, Math.max(4, Math.floor(band * step / 7))), { anchor: "middle", fill: TEXT }));
  });

  if (spec.kind === "bar" || spec.kind === "hbar") {
    const groups = stacked ? 1 : series.length;
    const thick = Math.min(24, Math.max(3, (band * 0.7) / groups - 2));
    labels.forEach((_, i) => {
      const start = (horizontal ? top : left) + band * (i + 0.5) - (groups * (thick + 2) - 2) / 2;
      let posAcc = 0;
      let negAcc = 0;
      series.forEach((s, si) => {
        const v = num(s.values[i]);
        if (!v) return;
        const off = stacked ? start : start + si * (thick + 2);
        const base = stacked ? (v >= 0 ? posAcc : negAcc) : 0;
        const a = valuePos(base);
        const b = valuePos(base + v);
        if (stacked) v >= 0 ? (posAcc += v) : (negAcc += v);
        // stacked segments keep a 2px surface gap
        const gap = stacked && base !== 0 ? 2 : 0;
        if (horizontal) {
          const x0 = Math.min(a, b) + (v >= 0 ? gap : 0);
          out.push(bar(x0, off, Math.abs(b - a) - gap, thick, color(si), true, v >= 0));
        } else {
          const y0 = Math.min(a, b);
          out.push(bar(off, y0, thick, Math.abs(b - a) - gap, color(si), false, v >= 0));
        }
      });
    });
  } else {
    // line / area
    series.forEach((s, si) => {
      const pts = labels.map((_, i) => {
        const v = s.values[i];
        return v == null || !Number.isFinite(v) ? null : ([left + band * (i + 0.5), valuePos(v)] as [number, number]);
      });
      const segments: [number, number][][] = [];
      let cur: [number, number][] = [];
      for (const p of pts) {
        if (p) cur.push(p);
        else if (cur.length) (segments.push(cur), (cur = []));
      }
      if (cur.length) segments.push(cur);
      for (const seg of segments) {
        const path = linePath(seg, spec.variant);
        if (spec.kind === "area")
          out.push(`<path d="${path}L${seg[seg.length - 1][0]},${zero}L${seg[0][0]},${zero}Z" fill="${color(si)}" fill-opacity="0.18"/>`);
        out.push(`<path d="${path}" fill="none" stroke="${color(si)}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
        if (seg.length <= 16)
          for (const [x, y] of seg) out.push(`<circle cx="${x}" cy="${y}" r="4" fill="${color(si)}" stroke="${SURFACE}" stroke-width="2"/>`);
      }
    });
  }
  out.push(horizontal
    ? `<line x1="${zero}" y1="${top}" x2="${zero}" y2="${bottom}" stroke="${MUTED}" stroke-width="1"/>`
    : `<line x1="${left}" y1="${zero}" x2="${right}" y2="${zero}" stroke="${MUTED}" stroke-width="1"/>`);
  if (spec.xLabel) out.push(text((left + right) / 2, H - 12, spec.xLabel, { anchor: "middle", fill: TEXT }));
  if (spec.yLabel) out.push(text(14, (top + bottom) / 2, spec.yLabel, { anchor: "middle", fill: TEXT, rotate: -90 }));
  return frame(out.join(""));
}

function linePath(pts: [number, number][], variant?: string): string {
  if (variant === "step")
    return pts.map(([x, y], i) => (i ? `H${x}V${y}` : `M${x},${y}`)).join("");
  if (variant === "natural" && pts.length > 2) {
    // Catmull-Rom to Bézier
    let d = `M${pts[0][0]},${pts[0][1]}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] ?? pts[i];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[i + 2] ?? p2;
      d += `C${p1[0] + (p2[0] - p0[0]) / 6},${p1[1] + (p2[1] - p0[1]) / 6} ${p2[0] - (p3[0] - p1[0]) / 6},${p2[1] - (p3[1] - p1[1]) / 6} ${p2[0]},${p2[1]}`;
    }
    return d;
  }
  return pts.map(([x, y], i) => `${i ? "L" : "M"}${x},${y}`).join("");
}

function arc(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number, fill: string): string {
  const large = a1 - a0 > Math.PI ? 1 : 0;
  const p = (r: number, a: number) => `${cx + r * Math.sin(a)},${cy - r * Math.cos(a)}`;
  if (a1 - a0 >= Math.PI * 2 - 1e-6) a1 = a0 + Math.PI * 2 - 1e-4;
  const d = r0 > 0
    ? `M${p(r1, a0)}A${r1},${r1} 0 ${large} 1 ${p(r1, a1)}L${p(r0, a1)}A${r0},${r0} 0 ${large} 0 ${p(r0, a0)}Z`
    : `M${cx},${cy}L${p(r1, a0)}A${r1},${r1} 0 ${large} 1 ${p(r1, a1)}Z`;
  return `<path d="${d}" fill="${fill}" stroke="${SURFACE}" stroke-width="2" stroke-linejoin="round"/>`;
}

function pie(spec: ChartSpec): string {
  const values = (spec.series[0]?.values ?? []).map((v) => Math.max(0, num(v)));
  const total = values.reduce((a, b) => a + b, 0) || 1;
  const semi = spec.appearance === "semiCircular";
  const donut = spec.variant === "donut";
  const cx = 230;
  const cy = semi ? 290 : H / 2;
  const r = semi ? 200 : 150;
  const out: string[] = [];
  let a = semi ? -Math.PI / 2 : 0;
  const span = semi ? Math.PI : Math.PI * 2;
  values.forEach((v, i) => {
    const b = a + (v / total) * span;
    out.push(arc(cx, cy, donut ? r * 0.6 : 0, r, a, b, color(i)));
    a = b;
  });
  if (donut) out.push(text(cx, cy + (semi ? -20 : 8), compact(total), { anchor: "middle", size: 26, weight: 600, fill: TEXT }));
  // Legend with shares on the right
  spec.labels.forEach((l, i) => {
    const y = 60 + i * 26;
    if (y > H - 20) return;
    out.push(`<rect x="440" y="${y - 10}" width="12" height="12" rx="2" fill="${color(i)}"/>`);
    out.push(text(460, y, truncate(l, 22), { fill: TEXT }));
    out.push(text(700, y, `${compact(values[i] ?? 0)} · ${Math.round(((values[i] ?? 0) / total) * 100)}%`, { anchor: "end" }));
  });
  return frame(out.join(""));
}

function radial(spec: ChartSpec): string {
  const values = (spec.series[0]?.values ?? []).map((v) => Math.max(0, num(v)));
  const max = Math.max(1, ...values);
  const cx = 230;
  const cy = H / 2;
  const out: string[] = [];
  const ring = Math.min(22, 140 / Math.max(values.length, 1));
  values.forEach((v, i) => {
    const r1 = 160 - i * (ring + 4);
    const r0 = r1 - ring;
    if (r0 <= 10) return;
    out.push(arc(cx, cy, r0, r1, 0, Math.PI * 2 - 1e-4, GRID));
    if (v > 0) out.push(arc(cx, cy, r0, r1, 0, (v / max) * Math.PI * 1.999, color(i)));
  });
  spec.labels.forEach((l, i) => {
    const y = 60 + i * 26;
    if (y > H - 20) return;
    out.push(`<rect x="440" y="${y - 10}" width="12" height="12" rx="2" fill="${color(i)}"/>`);
    out.push(text(460, y, truncate(l, 22), { fill: TEXT }));
    out.push(text(700, y, compact(values[i] ?? 0), { anchor: "end" }));
  });
  return frame(out.join(""));
}

function stacked1d(spec: ChartSpec): string {
  const values = (spec.series[0]?.values ?? []).map((v) => Math.max(0, num(v)));
  const total = values.reduce((a, b) => a + b, 0) || 1;
  const out: string[] = [];
  let x = 20;
  const width = W - 40;
  values.forEach((v, i) => {
    const w = (v / total) * width;
    if (w > 2) out.push(`<rect x="${x}" y="70" width="${w - 2}" height="28" rx="4" fill="${color(i)}"/>`);
    if (w > 46) out.push(text(x + 6, 124, `${Math.round((v / total) * 100)}%`, { fill: TEXT, weight: 600 }));
    x += w;
  });
  spec.labels.forEach((l, i) => {
    const col = i % 3;
    const rowY = 170 + Math.floor(i / 3) * 28;
    if (rowY > H - 20) return;
    out.push(`<rect x="${20 + col * 230}" y="${rowY - 10}" width="12" height="12" rx="2" fill="${color(i)}"/>`);
    out.push(text(38 + col * 230, rowY, `${truncate(l, 18)} · ${compact(values[i] ?? 0)}`, { fill: TEXT }));
  });
  return frame(out.join(""), -120);
}

function radar(spec: ChartSpec): string {
  const n = spec.labels.length;
  const cx = W / 2;
  const cy = H / 2 + (spec.series.length > 1 ? 14 : 0);
  const r = 130;
  const max = Math.max(1, ...spec.series.flatMap((s) => s.values.map(num)));
  const out: string[] = [legend(spec.series.map((s) => s.name), 20)];
  const at = (i: number, f: number) => [cx + r * f * Math.sin((i / n) * Math.PI * 2), cy - r * f * Math.cos((i / n) * Math.PI * 2)];
  for (const f of [0.25, 0.5, 0.75, 1]) {
    out.push(`<polygon points="${spec.labels.map((_, i) => at(i, f).join(",")).join(" ")}" fill="none" stroke="${GRID}"/>`);
  }
  spec.labels.forEach((l, i) => {
    const [x, y] = at(i, 1.14);
    out.push(text(x, y + 4, truncate(l, 16), { anchor: Math.abs(x - cx) < 10 ? "middle" : x > cx ? "start" : "end", fill: TEXT }));
  });
  spec.series.forEach((s, si) => {
    const pts = spec.labels.map((_, i) => at(i, Math.max(0, num(s.values[i])) / max).join(",")).join(" ");
    out.push(`<polygon points="${pts}" fill="${color(si)}" fill-opacity="0.16" stroke="${color(si)}" stroke-width="2" stroke-linejoin="round"/>`);
  });
  return frame(out.join(""));
}

function scatter(spec: ChartSpec): string {
  const sets = spec.points ?? [];
  const all = sets.flatMap((s) => s.points);
  const xs = ticks(Math.min(0, ...all.map((p) => num(p.x))), Math.max(1, ...all.map((p) => num(p.x))));
  const ys = ticks(Math.min(0, ...all.map((p) => num(p.y))), Math.max(1, ...all.map((p) => num(p.y))));
  const left = 64;
  const right = W - 20;
  const top = 16 + (sets.length > 1 ? 30 : 0);
  const bottom = H - (spec.xLabel ? 54 : 40);
  const sx = (v: number) => left + ((v - xs[0]) / (xs[xs.length - 1] - xs[0])) * (right - left);
  const sy = (v: number) => bottom - ((v - ys[0]) / (ys[ys.length - 1] - ys[0])) * (bottom - top);
  const out: string[] = [legend(sets.map((s) => s.name), 20)];
  for (const t of ys) out.push(`<line x1="${left}" y1="${sy(t)}" x2="${right}" y2="${sy(t)}" stroke="${GRID}"/>`, text(left - 8, sy(t) + 4, compact(t), { anchor: "end" }));
  for (const t of xs) out.push(text(sx(t), bottom + 18, compact(t), { anchor: "middle" }));
  const zmax = Math.max(1, ...all.map((p) => num(p.z)));
  sets.forEach((s, si) => {
    for (const p of s.points) {
      const r = p.z != null ? 4 + (num(p.z) / zmax) * 10 : 5;
      out.push(`<circle cx="${sx(num(p.x))}" cy="${sy(num(p.y))}" r="${r}" fill="${color(si)}" fill-opacity="0.85" stroke="${SURFACE}" stroke-width="2"/>`);
    }
  });
  if (spec.xLabel) out.push(text((left + right) / 2, H - 12, spec.xLabel, { anchor: "middle", fill: TEXT }));
  if (spec.yLabel) out.push(text(14, (top + bottom) / 2, spec.yLabel, { anchor: "middle", fill: TEXT, rotate: -90 }));
  return frame(out.join(""));
}

export function chartSvg(spec: ChartSpec): string {
  switch (spec.kind) {
    case "pie":
      return pie(spec);
    case "radial":
      return radial(spec);
    case "stacked1d":
      return stacked1d(spec);
    case "radar":
      return radar(spec);
    case "scatter":
      return scatter(spec);
    default:
      return cartesian(spec);
  }
}

/** A Unicode bar chart for code blocks, used when images are turned off. */
export function chartText(spec: ChartSpec, width = 28): string {
  if (spec.kind === "scatter") {
    return (spec.points ?? []).map((s) => `${s.name}\n${s.points.map((p) => `  (${p.x}, ${p.y}${p.z != null ? `, ${p.z}` : ""})`).join("\n")}`).join("\n\n");
  }
  const labelW = Math.min(18, Math.max(4, ...spec.labels.map((l) => l.length)));
  const all = spec.series.flatMap((s) => s.values.map((v) => Math.abs(num(v))));
  const max = Math.max(1, ...all);
  const blocks = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];
  const barOf = (v: number) => {
    const cells = (Math.abs(v) / max) * width;
    const full = Math.floor(cells);
    return "█".repeat(full) + blocks[Math.round((cells - full) * 7)];
  };
  const lines: string[] = [];
  const multi = spec.series.length > 1;
  spec.labels.forEach((l, i) => {
    spec.series.forEach((s, si) => {
      const v = num(s.values[i]);
      const name = si === 0 ? truncate(l, labelW).padEnd(labelW) : " ".repeat(labelW);
      lines.push(`${name} ${barOf(v)} ${compact(v)}${multi ? `  ${s.name}` : ""}`);
    });
  });
  return lines.join("\n");
}
