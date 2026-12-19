import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Wordmark } from "../src/components/Wordmark.tsx";
import type { Brand } from "@thenetwork/core/rules/brandIdentity";

const brand = { name: "ntwrk", domain: "ntwrk.party", logo: "GraphMark" } as Brand;

describe("Wordmark", () => {
  test("blank text and href fall back to the brand name and the landing page", () => {
    const html = renderToStaticMarkup(<Wordmark brand={brand} href=" ">{"   "}</Wordmark>);
    expect(html).toContain('href="/"');
    expect(html).toContain("ntwrk");
  });

  test("explicit text and href are kept", () => {
    const html = renderToStaticMarkup(<Wordmark brand={brand} href="/home">ntwrk.party</Wordmark>);
    expect(html).toContain('href="/home"');
    expect(html).toContain("ntwrk.party");
  });
});
