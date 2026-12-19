import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { SkipLink } from "../src/components/SkipLink.tsx";

describe("SkipLink", () => {
  test("a bare id and a blank target still land on a fragment", () => {
    expect(renderToStaticMarkup(<SkipLink href="main">Skip</SkipLink>)).toContain('href="#main"');
    expect(renderToStaticMarkup(<SkipLink href="">Skip</SkipLink>)).toContain('href="#main"');
    expect(renderToStaticMarkup(<SkipLink href="  ">Skip</SkipLink>)).toContain('href="#main"');
  });

  test("a fragment target is kept as given", () => {
    expect(renderToStaticMarkup(<SkipLink href="#content">Skip</SkipLink>)).toContain('href="#content"');
    expect(renderToStaticMarkup(<SkipLink>Skip</SkipLink>)).toContain('href="#main"');
  });
});
