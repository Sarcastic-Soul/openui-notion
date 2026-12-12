// Charts: drawn to PNG and uploaded with Notion's file upload API into an image block, with
// an optional "Data" toggle holding the numbers as a Notion table. With `charts: "text"`,
// a Unicode bar chart in a code block instead (no upload needed).
// Series, Slice, Point and ScatterSeries are data: they render through their chart.
import type { ElementNode } from "@openuidev/lang-core";
import { isElementNode } from "@openuidev/lang-core";
import { chartSvg, chartText, type ChartKind, type ChartSpec } from "../charts/svg.js";
import { hashOf, svgToPng } from "../charts/png.js";
import { bold, gray, join, str, text } from "../notion/rich-text.js";
import type { MapContext, NotionComponent } from "../render/context.js";
import { codeBlock, tableBlock } from "../render/markdown.js";
import { block, paragraph, toggle, type VBlock } from "../render/vblock.js";

type P = Record<string, any>;
const props = (n: ElementNode) => n.props as P;
const elements = (v: unknown) => (Array.isArray(v) ? v : []).filter(isElementNode) as ElementNode[];
const nums = (v: unknown) => (Array.isArray(v) ? v.map((x) => (typeof x === "number" && Number.isFinite(x) ? x : x == null ? null : Number(x) || 0)) : []);

const NAMES: Record<ChartKind, string> = {
  bar: "Bar chart",
  hbar: "Horizontal bar chart",
  line: "Line chart",
  area: "Area chart",
  radar: "Radar chart",
  pie: "Pie chart",
  radial: "Radial chart",
  stacked1d: "Stacked bar",
  scatter: "Scatter chart",
};

/** labels + Series[] charts */
function seriesSpec(kind: ChartKind) {
  return (n: ElementNode): ChartSpec => {
    const p = props(n);
    return {
      kind,
      labels: (Array.isArray(p.labels) ? p.labels : []).map(str),
      series: elements(p.series).map((s) => ({ name: str((s.props as P).category), values: nums((s.props as P).values) })),
      variant: p.variant,
      xLabel: p.xLabel ? str(p.xLabel) : undefined,
      yLabel: p.yLabel ? str(p.yLabel) : undefined,
    };
  };
}

/** labels + values[] charts */
function valuesSpec(kind: ChartKind) {
  return (n: ElementNode): ChartSpec => {
    const p = props(n);
    return {
      kind,
      labels: (Array.isArray(p.labels) ? p.labels : []).map(str),
      series: [{ name: "", values: nums(p.values) }],
      variant: p.variant,
      appearance: p.appearance,
    };
  };
}

function scatterSpec(n: ElementNode): ChartSpec {
  const p = props(n);
  return {
    kind: "scatter",
    labels: [],
    series: [],
    xLabel: p.xLabel ? str(p.xLabel) : undefined,
    yLabel: p.yLabel ? str(p.yLabel) : undefined,
    points: elements(p.datasets).map((d) => ({
      name: str((d.props as P).name),
      points: elements((d.props as P).points).map((pt) => ({ x: Number((pt.props as P).x) || 0, y: Number((pt.props as P).y) || 0, z: (pt.props as P).z == null ? undefined : Number((pt.props as P).z) })),
    })),
  };
}

/** Enough data to draw: labels, and every series as long as the labels. */
function ready(spec: ChartSpec): boolean {
  if (spec.kind === "scatter") return (spec.points ?? []).some((s) => s.points.length > 0);
  return spec.labels.length > 0 && spec.series.length > 0 && spec.series.every((s) => s.values.length >= spec.labels.length);
}

function caption(spec: ChartSpec) {
  const names = spec.kind === "scatter" ? (spec.points ?? []).map((s) => s.name) : spec.series.map((s) => s.name);
  const named = names.filter(Boolean);
  return `${NAMES[spec.kind]}${named.length ? ` · ${named.join(", ")}` : ""}`;
}

function dataTable(key: string, spec: ChartSpec): VBlock {
  let rows;
  if (spec.kind === "scatter") {
    rows = [[bold("Series"), bold("x"), bold("y"), bold("z")], ...(spec.points ?? []).flatMap((s) => s.points.map((p) => [text(s.name), text(String(p.x)), text(String(p.y)), text(p.z == null ? "" : String(p.z))]))];
  } else {
    const header = [bold(spec.kind === "pie" || spec.kind === "radial" || spec.kind === "stacked1d" ? "Label" : "Category"), ...spec.series.map((s) => bold(s.name || "Value"))];
    rows = [header, ...spec.labels.map((l, i) => [text(l), ...spec.series.map((s) => text(s.values[i] == null ? "" : String(s.values[i])))])];
  }
  return toggle(key, join(text("Data "), gray(`(${NAMES[spec.kind].toLowerCase()})`)), [tableBlock(`${key}:t`, rows, true)]);
}

function chart(toSpec: (n: ElementNode) => ChartSpec): NotionComponent {
  return {
    blocks(n: ElementNode, ctx: MapContext) {
      const spec = toSpec(n);
      if (!ready(spec)) {
        // Data still streaming in: write nothing yet, so the chart isn't a paragraph first
        if (ctx.isStreaming) return [];
        return [paragraph(ctx.key, text(`📊 ${NAMES[spec.kind]}: waiting for data…`, { italic: true }), "gray")];
      }
      if (ctx.options.charts === "text") {
        return [paragraph(ctx.sub("title"), bold(`📊 ${caption(spec)}`)), codeBlock(ctx.key, chartText(spec), "plain text")];
      }
      const svg = chartSvg(spec);
      const hash = hashOf(svg);
      const image = block(ctx.key, "image", { caption: text(caption(spec)) }, [], {
        upload: {
          filename: `${spec.kind}-chart-${hash}.png`,
          contentType: "image/png",
          hash,
          caption: text(caption(spec)),
          render: () => svgToPng(svg),
        },
      });
      return ctx.options.chartData ? [image, dataTable(ctx.sub("data"), spec)] : [image];
    },
  };
}

const dataOnly: NotionComponent = {};

export const chartComponents: Record<string, NotionComponent> = {
  BarChart: chart(seriesSpec("bar")),
  LineChart: chart(seriesSpec("line")),
  AreaChart: chart(seriesSpec("area")),
  RadarChart: chart(seriesSpec("radar")),
  HorizontalBarChart: chart(seriesSpec("hbar")),
  PieChart: chart(valuesSpec("pie")),
  RadialChart: chart(valuesSpec("radial")),
  SingleStackedBarChart: chart(valuesSpec("stacked1d")),
  ScatterChart: chart(scatterSpec),
  Series: dataOnly,
  Slice: dataOnly,
  Point: dataOnly,
  ScatterSeries: dataOnly,
};
