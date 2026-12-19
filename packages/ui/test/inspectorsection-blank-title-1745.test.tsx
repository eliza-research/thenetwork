import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { InspectorSection } from "../src/components/console/InspectorSection.tsx";

it("names the section when its title is only whitespace", () => {
  const html = renderToStaticMarkup(<InspectorSection title="   ">Facts</InspectorSection>);
  expect(html).toContain(">Section</h3>");
});
it("keeps a real title", () => {
  const html = renderToStaticMarkup(<InspectorSection title="Match facts">Facts</InspectorSection>);
  expect(html).toContain(">Match facts</h3>");
});
