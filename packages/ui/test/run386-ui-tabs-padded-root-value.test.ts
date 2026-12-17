import { describe, expect, test } from "vitest";
import { tabsValueOf } from "../src/components/Tabs.tsx";

describe("ui-tabs-padded-root-value", () => {
  test("ui-tabs-padded-root-value", () => {
    expect(tabsValueOf("  weekly  ")).toBe("weekly"); expect(tabsValueOf("  daily  ")).toBe("daily");
    expect(tabsValueOf("   ")).toBeUndefined(); expect(tabsValueOf(undefined)).toBeUndefined(); expect(tabsValueOf("weekly")).toBe("weekly");
  });
});
