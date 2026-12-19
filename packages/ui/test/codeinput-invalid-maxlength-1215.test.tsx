import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { CodeInput } from "../src/components/CodeInput.tsx";

describe("CodeInput", () => {
  test("a maxLength that is not a positive whole number falls back to 8", () => {
    for (const maxLength of [0, -1, 2.5, NaN, Infinity]) {
      const html = renderToStaticMarkup(<CodeInput aria-label="Code" maxLength={maxLength} />);
      expect(html).toContain('maxlength="8"');
    }
  });

  test("a whole-number maxLength is kept", () => {
    expect(renderToStaticMarkup(<CodeInput aria-label="Code" maxLength={6} />)).toContain('maxlength="6"');
    expect(renderToStaticMarkup(<CodeInput aria-label="Code" />)).toContain('maxlength="8"');
  });
});
