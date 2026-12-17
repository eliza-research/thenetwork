import { describe, expect, test } from "vitest";
import { tabsLabelOf } from "../src/components/Tabs.tsx";

describe("ui-tabs-padded-aria-label", () => {
  test("ui-tabs-padded-aria-label", () => {
    expect(tabsLabelOf("  Member tabs  ")).toBe("Member tabs");
    expect(tabsLabelOf("   ")).toBeUndefined(); expect(tabsLabelOf(undefined)).toBeUndefined(); expect(tabsLabelOf("Member tabs")).toBe("Member tabs");
  });
});
