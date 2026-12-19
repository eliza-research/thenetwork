import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { NotFoundView } from "../src/components/NotFoundView.tsx";

it("names the destination when the site name is only whitespace", () => {
  const html = renderToStaticMarkup(<NotFoundView name="   " />);
  expect(html).toContain("Back to the landing page");
});
it("keeps a real site name", () => {
  const html = renderToStaticMarkup(<NotFoundView name="slop.date" />);
  expect(html).toContain("Back to slop.date");
});
