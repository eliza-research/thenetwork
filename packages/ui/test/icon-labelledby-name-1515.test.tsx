import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Icon } from "../src/components/Icon.tsx";

describe("Icon accessible name", () => {
  test("a name from aria-labelledby is not hidden", () => {
    const html = renderToStaticMarkup(<Icon name="close" aria-labelledby="close-name" />);
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-labelledby="close-name"');
    expect(html).not.toContain("aria-hidden");
  });

  test("a label is not hidden by a stray aria-hidden", () => {
    const html = renderToStaticMarkup(<Icon name="close" label="Close" aria-hidden />);
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Close"');
    expect(html).not.toContain("aria-hidden");
  });

  test("an unnamed icon stays decorative", () => {
    const html = renderToStaticMarkup(<Icon name="close" />);
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain('role="img"');
  });
});
