import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { EmptyState } from "../src/components/EmptyState.tsx";

describe("EmptyState blank icon", () => {
  test("a blank icon shows no empty icon row", () => {
    for (const icon of ["   ", "", [" ", null, false]]) {
      const html = renderToStaticMarkup(<EmptyState title="No plans yet" icon={icon} />);
      expect(html).not.toContain("aria-hidden");
      expect(html).toContain("No plans yet");
    }
  });
  test("a real icon still shows", () => {
    const html = renderToStaticMarkup(<EmptyState title="No plans yet" icon={<span>*</span>} />);
    expect(html).toContain("aria-hidden");
    expect(html).toContain("*");
  });
});
