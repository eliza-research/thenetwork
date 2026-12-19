import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { VisuallyHidden } from "../src/components/VisuallyHidden.tsx";

describe("VisuallyHidden", () => {
  test("a stray aria-hidden or hidden does not silence the text", () => {
    const html = renderToStaticMarkup(
      <VisuallyHidden aria-hidden hidden>
        Trend
      </VisuallyHidden>,
    );
    expect(html).not.toContain("aria-hidden");
    expect(html).not.toContain("hidden=");
    expect(html).toContain("sr-only");
    expect(html).toContain("Trend");
  });

  test("plain text is unchanged", () => {
    const html = renderToStaticMarkup(<VisuallyHidden>Trend</VisuallyHidden>);
    expect(html).toContain("sr-only");
    expect(html).toContain("Trend");
  });
});
