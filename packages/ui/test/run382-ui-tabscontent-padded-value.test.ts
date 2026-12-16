import { describe, expect, test } from "vitest";
import { tabsValueOf } from "../src/components/Tabs.tsx";

describe("ui-tabscontent-padded-value", () => {
  test("ui-tabscontent-padded-value", () => {
    expect(tabsValueOf("  weekly  ")).toBe("weekly");
    expect(tabsValueOf("   ")).toBe(""); expect(tabsValueOf("weekly")).toBe("weekly");
    expect(tabsValueOf("  weekly  ")).toBe(tabsValueOf("weekly"));
  });
});
