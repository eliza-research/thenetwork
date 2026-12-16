import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { KpiGrid, hasVisibleChildren } from "../src/components/console/KpiGrid.tsx";

describe("ui-kpigrid-blank-children", () => {
  test("ui-kpigrid-blank-children", () => {
    expect(renderToStaticMarkup(createElement(KpiGrid, null, " "))).toBe("");
    expect(renderToStaticMarkup(createElement(KpiGrid, null, [" ", ""]))).toBe("");
    expect(renderToStaticMarkup(createElement(KpiGrid, null, [null, false, ""]))).toBe("");
    expect(renderToStaticMarkup(createElement(KpiGrid, null))).toBe("");
    expect(renderToStaticMarkup(createElement(KpiGrid, null, createElement("span", null, "42")))).toContain("grid");
    expect(hasVisibleChildren([[" "], [null]])).toBe(false);
    expect(hasVisibleChildren([[" "], ["x"]])).toBe(true);
    expect(hasVisibleChildren(0)).toBe(true);
  });
});
