import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { BlockedStep } from "../src/components/BlockedStep.tsx";

it("shows the reason text when the override is only whitespace", () => {
  const html = renderToStaticMarkup(<BlockedStep reason="UnderAge" messages={{ UnderAge: "   " }} homeLabel="Back home" />);
  expect(html).toContain("You must be 13 or older to join.");
});
it("still shows a real override", () => {
  const html = renderToStaticMarkup(<BlockedStep reason="UnderAge" messages={{ UnderAge: "Too young for this lane." }} homeLabel="Back home" />);
  expect(html).toContain("Too young for this lane.");
});
