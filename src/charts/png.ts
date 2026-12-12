// SVG to PNG with resvg (a prebuilt native module, no browser). Rendered at 2x for sharp images.
import { createHash } from "node:crypto";

export async function svgToPng(svg: string, scale = 2): Promise<Uint8Array> {
  const { Resvg } = await import("@resvg/resvg-js");
  const resvg = new Resvg(svg, {
    fitTo: { mode: "zoom", value: scale },
    font: { loadSystemFonts: true, defaultFontFamily: "DejaVu Sans" },
    background: "#ffffff",
  });
  return resvg.render().asPng();
}

export function hashOf(s: string): string {
  return createHash("sha1").update(s).digest("hex").slice(0, 16);
}
