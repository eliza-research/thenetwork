import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { SiteFooter } from "../src/components/SiteFooter.tsx";

describe("SiteFooter origin", () => {
  test("a trailing-slash or padded origin makes single-slash links", () => {
    for (const origin of ["https://example.com/", "  https://example.com//  "]) {
      const html = renderToStaticMarkup(<SiteFooter origin={origin} />);
      expect(html).toContain('href="https://example.com/');
      expect(html).not.toContain("example.com//");
      expect(html).not.toContain('href="  ');
    }
  });
  test("no origin still makes root-relative links", () => {
    const html = renderToStaticMarkup(<SiteFooter />);
    expect(html).toContain('href="/');
    expect(html).not.toContain('href="//');
  });
});
