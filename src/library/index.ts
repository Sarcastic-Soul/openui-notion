// The Notion library: the standard OpenUI library's prop schemas (vendored from react-ui, so the
// same system prompt works) with a Notion mapper as each component's renderer.
import { createLibrary, type ComponentGroup, type PromptOptions } from "@openuidev/lang-core";
import { cardComponents } from "../components/cards.js";
import { chartComponents } from "../components/charts.js";
import { contentComponents } from "../components/content.js";
import { formComponents } from "../components/forms.js";
import { layoutComponents } from "../components/layout.js";
import { tableComponents } from "../components/tables.js";
import type { NotionComponent } from "../render/context.js";
import {
  standardComponentGroups,
  standardComponents,
  standardPromptOptions,
  standardRoot,
} from "./schemas.js";

export const notionComponents: Record<string, NotionComponent> = {
  ...layoutComponents,
  ...contentComponents,
  ...tableComponents,
  ...chartComponents,
  ...formComponents,
  ...cardComponents,
};

export const notionLibrary = createLibrary<NotionComponent>({
  root: standardRoot,
  componentGroups: standardComponentGroups as ComponentGroup[],
  components: standardComponents.map((c) => {
    const component = notionComponents[c.name];
    if (!component) throw new Error(`openui-notion: no Notion mapping for ${c.name}`);
    return { ...c, component };
  }),
});

/** The web's prompt options (examples and rules), so prompts match the web exactly. */
export const notionPromptOptions = standardPromptOptions as PromptOptions;

/** The system prompt for a model: the same text the standard web library produces. */
export function systemPrompt(extra: PromptOptions = {}): string {
  return notionLibrary.prompt({ ...notionPromptOptions, ...extra });
}
