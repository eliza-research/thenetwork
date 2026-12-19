import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { SiteFooter } from "../src/components/SiteFooter.tsx";

it("links a repeated page only once", () => {
  const html = renderToStaticMarkup(<SiteFooter pages={["PrivacyPage", "PrivacyPage", "TermsPage"]} />);
  expect(html.match(/href="\/privacy"/g)).toHaveLength(1);
  expect(html.match(/href="\/terms"/g)).toHaveLength(1);
});
it("keeps distinct pages in order", () => {
  const html = renderToStaticMarkup(<SiteFooter pages={["TermsPage", "PrivacyPage"]} />);
  expect(html.indexOf("/terms")).toBeLessThan(html.indexOf("/privacy"));
});
