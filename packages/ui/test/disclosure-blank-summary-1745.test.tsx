import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Disclosure } from "../src/components/Disclosure.tsx";

it("names the button Details when the summary is only whitespace", () => {
  const html = renderToStaticMarkup(<Disclosure summary="   ">Body</Disclosure>);
  expect(html).toContain("Details");
});
it("keeps a real summary", () => {
  const html = renderToStaticMarkup(<Disclosure summary="Why this matched">Body</Disclosure>);
  expect(html).toContain("Why this matched");
  expect(html).not.toContain("Details");
});
