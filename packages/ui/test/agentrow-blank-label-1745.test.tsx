import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ntwrkBrand } from "@thenetwork/core/rules/brandIdentity";
import { landingLinks } from "../src/brand/landing.ts";
import { AgentRow } from "../src/components/AgentRow.tsx";

const links = landingLinks(ntwrkBrand.app, { textLine: "+15555550100" });

it("names the agent navigation when its aria-label is only whitespace", () => {
  const html = renderToStaticMarkup(<AgentRow app={ntwrkBrand.app} links={links} aria-label="   " />);
  expect(html).toContain('aria-label="Open your agent"');
});
it("keeps a real aria-label", () => {
  const html = renderToStaticMarkup(<AgentRow app={ntwrkBrand.app} links={links} aria-label="Pick an assistant" />);
  expect(html).toContain('aria-label="Pick an assistant"');
});
