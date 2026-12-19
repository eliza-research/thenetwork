import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Checkbox } from "../src/components/Checkbox.tsx";

describe("Checkbox indeterminate", () => {
  test("an indeterminate box carries a dash for its mixed state, not only the check", () => {
    const html = renderToStaticMarkup(<Checkbox checked="indeterminate" aria-label="Some chosen" />);
    expect(html).toContain('aria-checked="mixed"');
    expect(html).toContain('data-state="indeterminate"');
    // The dash shows only in the indeterminate state; the check hides there.
    expect(html).toContain('d="M3 8h10"');
    expect(html).toContain("group-data-[state=indeterminate]:block");
    expect(html).toContain("group-data-[state=indeterminate]:hidden");
  });

  test("a checked box still renders its check", () => {
    const html = renderToStaticMarkup(<Checkbox checked aria-label="Chosen" />);
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('d="m3 8.5 3.5 3.5 6.5-8"');
  });
});
