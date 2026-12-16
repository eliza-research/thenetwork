import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Input } from "../src/components/Input.tsx";

describe("ui-input-blank-aria-label", () => {
  test("ui-input-blank-aria-label", () => {
    expect(renderToStaticMarkup(createElement(Input, { "aria-label": " " }))).not.toContain("aria-label");
    expect(renderToStaticMarkup(createElement(Input, { "aria-label": "\u200b" }))).not.toContain("aria-label");
    expect(renderToStaticMarkup(createElement(Input, { "aria-label": "\u2060\u200b" }))).not.toContain("aria-label");
    expect(renderToStaticMarkup(createElement(Input, { "aria-label": " Email " }))).toContain('aria-label="Email"');
  });
});
