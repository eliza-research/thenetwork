import { describe, expect, test } from "vitest";
import { tabsListLabelOf } from "../src/components/Tabs.tsx";

describe("ui-tabslist-padded-aria-label", () => {
  test("ui-tabslist-padded-aria-label", () => {
    expect(tabsListLabelOf("  Cadence  ")).toBe("Cadence");
    expect(tabsListLabelOf("   ")).toBeUndefined(); expect(tabsListLabelOf(undefined)).toBeUndefined(); expect(tabsListLabelOf("Cadence")).toBe("Cadence");
  });
});
