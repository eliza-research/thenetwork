import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Disclosure, hasVisibleChildren } from "../src/components/Disclosure.tsx";

describe("ui-disclosure-blank-children", () => {
  test("ui-disclosure-blank-children", () => {
    expect(hasVisibleChildren(false)).toBe(false);
    expect(hasVisibleChildren(null)).toBe(false);
    expect(hasVisibleChildren(undefined)).toBe(false);
    expect(hasVisibleChildren([])).toBe(false);
    expect(hasVisibleChildren([" ", ""])).toBe(false);
    expect(hasVisibleChildren(" ")).toBe(false);
    expect(hasVisibleChildren("Details")).toBe(true);
    expect(hasVisibleChildren(createElement("p", null, "Details"))).toBe(true);
    const blank = renderToStaticMarkup(createElement(Disclosure, { summary: "More" }, false));
    expect(blank).toContain("More");
    expect(blank).not.toContain("pt-2");
    const blankArray = renderToStaticMarkup(createElement(Disclosure, { summary: "More" }, ["  "]));
    expect(blankArray).not.toContain("pt-2");
  });
});
