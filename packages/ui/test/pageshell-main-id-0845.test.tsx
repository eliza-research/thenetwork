import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { PageShell } from "../src/components/PageShell.tsx";
import type { Brand } from "@thenetwork/core/rules/brandIdentity";

const brand = { name: "ntwrk", domain: "ntwrk.party", logo: "GraphMark" } as Brand;

describe("PageShell main id", () => {
  test("an outer id of main is not duplicated beside the landmark", () => {
    const html = renderToStaticMarkup(<PageShell brand={brand} id="main">Body</PageShell>);
    expect(html.match(/id="main"/g)).toHaveLength(1);
    expect(html).toContain('<main id="main"');
  });
  test("another outer id is kept", () => {
    const html = renderToStaticMarkup(<PageShell brand={brand} id="page">Body</PageShell>);
    expect(html).toContain('id="page"');
    expect(html).toContain('<main id="main"');
  });
});
