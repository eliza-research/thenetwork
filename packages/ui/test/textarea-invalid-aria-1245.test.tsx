import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Textarea } from "../src/components/Textarea.tsx";

describe("Textarea", () => {
  test("invalid wins over a stray aria-invalid=false", () => {
    const html = renderToStaticMarkup(<Textarea invalid aria-invalid={false} aria-label="Bio" />);
    expect(html).toContain('aria-invalid="true"');
  });

  test("an explicit aria-invalid alone is honoured, and a plain field has none", () => {
    expect(renderToStaticMarkup(<Textarea aria-invalid="grammar" aria-label="Bio" />)).toContain('aria-invalid="grammar"');
    expect(renderToStaticMarkup(<Textarea aria-label="Bio" />)).not.toContain("aria-invalid");
  });
});
