import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { SkipLink } from "../src/components/SkipLink.tsx";

describe("SkipLink name", () => {
  test("no text still says where it goes", () => {
    expect(renderToStaticMarkup(<SkipLink />)).toContain("Skip to main content");
    expect(renderToStaticMarkup(<SkipLink>   </SkipLink>)).toContain("Skip to main content");
  });

  test("a blank aria-label does not override the text", () => {
    const html = renderToStaticMarkup(<SkipLink aria-label="  ">Skip the header</SkipLink>);
    expect(html).toContain("Skip the header");
    expect(html).not.toContain('aria-label="  "');
  });

  test("real text is kept", () => {
    const html = renderToStaticMarkup(<SkipLink href="#content">Skip to content</SkipLink>);
    expect(html).toContain('href="#content"');
    expect(html).toContain("Skip to content");
    expect(html).not.toContain("Skip to main content");
  });
});
