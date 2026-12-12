import { describe, expect, it } from "vitest";
import { chartSvg, chartText, type ChartSpec } from "../src/charts/svg.js";
import { svgToPng } from "../src/charts/png.js";

const bar: ChartSpec = { kind: "bar", labels: ["Mon", "Tue"], series: [{ name: "Pages", values: [3, 5] }, { name: "Edits", values: [1, 2] }] };

describe("charts", () => {
  it("draws every chart kind as SVG", () => {
    const kinds: ChartSpec[] = [
      bar,
      { ...bar, kind: "hbar" },
      { ...bar, kind: "line" },
      { ...bar, kind: "area" },
      { ...bar, kind: "radar", labels: ["a", "b", "c"], series: [{ name: "s", values: [1, 2, 3] }] },
      { kind: "pie", labels: ["a", "b"], series: [{ name: "", values: [1, 3] }] },
      { kind: "radial", labels: ["a", "b"], series: [{ name: "", values: [1, 3] }] },
      { kind: "stacked1d", labels: ["a", "b"], series: [{ name: "", values: [1, 3] }] },
      { kind: "scatter", labels: [], series: [], points: [{ name: "s", points: [{ x: 1, y: 2 }, { x: 2, y: 4, z: 3 }] }] },
    ];
    for (const spec of kinds) {
      const svg = chartSvg(spec);
      expect(svg, spec.kind).toMatch(/^<svg[\s\S]*<\/svg>$/);
      expect(svg, spec.kind).not.toContain("NaN");
    }
  });

  it("shows a legend for two series", () => {
    const svg = chartSvg(bar);
    expect(svg).toContain(">Pages<");
    expect(svg).toContain(">Edits<");
  });

  it("renders a PNG", async () => {
    const png = await svgToPng(chartSvg(bar));
    expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it("has a text fallback", () => {
    expect(chartText(bar)).toContain("Pages");
  });
});
