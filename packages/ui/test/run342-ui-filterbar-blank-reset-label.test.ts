import { describe, expect, test } from "vitest";
import { FilterBar } from "../src/components/console/FilterBar.tsx";

describe("ui-filterbar-blank-reset-label", () => {
  test("ui-filterbar-blank-reset-label", () => {
    { expect(JSON.stringify(FilterBar({ drawerOpen: false, tab: "ReviewTab", items: [], onReset: () => {}, resetLabel: "   " }))).toContain("Reset"); }
    { expect(JSON.stringify(FilterBar({ drawerOpen: false, tab: "ReviewTab", items: [], onReset: () => {}, resetLabel: " Clear filters " }))).toContain("Clear filters"); }
  });
});
