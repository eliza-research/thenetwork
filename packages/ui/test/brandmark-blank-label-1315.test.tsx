import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { BrandMark } from "../src/components/BrandMark.tsx";

describe("BrandMark", () => {
  test("a blank aria-label leaves the mark decorative", () => {
    const html = renderToStaticMarkup(<BrandMark logo="GraphMark" aria-label="  " />);
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain('role="img"');
  });

  test("a real aria-label still names the mark", () => {
    const html = renderToStaticMarkup(<BrandMark logo="GraphMark" aria-label="Acme" />);
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Acme"');
  });
});
