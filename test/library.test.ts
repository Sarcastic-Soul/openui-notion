// The vendored library must be the real openuiLibrary: same prompt, same JSON schema, every
// component with a Notion mapper. Then the same backend prompt works for this renderer.
import { describe, expect, it } from "vitest";
import { openuiLibrary, openuiPromptOptions } from "@openuidev/react-ui/genui-lib";
import { notionComponents, notionLibrary, notionPromptOptions } from "../src/library/index.js";
import { standardComponents } from "../src/library/schemas.js";

describe("standard library", () => {
  it("has all 82 components, each with a Notion mapper", () => {
    expect(standardComponents).toHaveLength(82);
    expect(Object.keys(notionLibrary.components)).toHaveLength(82);
    // Chart data pieces are read by their chart, never drawn on their own
    const dataOnly = new Set(["Series", "Slice", "Point", "ScatterSeries"]);
    for (const c of standardComponents) {
      const m = notionComponents[c.name];
      expect(m, c.name).toBeDefined();
      expect(Boolean(m.blocks || m.inline), c.name).toBe(!dataOnly.has(c.name));
    }
  });

  it("matches openuiLibrary's spec and JSON schema", () => {
    expect(JSON.parse(JSON.stringify(notionLibrary.toSpec()))).toEqual(JSON.parse(JSON.stringify(openuiLibrary.toSpec())));
    expect(notionLibrary.toJSONSchema()).toEqual(openuiLibrary.toJSONSchema());
  });

  it("produces the same system prompt", () => {
    expect(notionLibrary.prompt(notionPromptOptions)).toBe(openuiLibrary.prompt(openuiPromptOptions));
  });
});
