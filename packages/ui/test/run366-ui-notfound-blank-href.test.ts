import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NotFoundView, notFoundHref } from "../src/components/NotFoundView.tsx";

describe("ui-notfound-blank-href", () => {
  test("ui-notfound-blank-href", () => {
    expect(notFoundHref(null)).toBe("/");
    expect(notFoundHref(undefined)).toBe("/");
    expect(notFoundHref("")).toBe("/");
    expect(notFoundHref("   ")).toBe("/");
    expect(notFoundHref("\u200b")).toBe("/");
    expect(notFoundHref(" /home ")).toBe("/home");
    const markup = renderToStaticMarkup(createElement(NotFoundView, { name: "Home", href: null as never }));
    expect(markup).toContain('href="/"');
    expect(markup).toContain("Back to Home");
  });
});
