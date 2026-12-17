import { describe, expect, test } from "vitest";
import { Tabs, TabsContent, TabsTrigger, tabsValueOf } from "../src/components/Tabs.tsx";

describe("ui-tabs-padded-root-value", () => {
  test("ui-tabs-padded-root-value", () => {
    expect(tabsValueOf("  weekly  ")).toBe("weekly"); expect(tabsValueOf("  daily  ")).toBe("daily");
    expect(tabsValueOf("   ")).toBeUndefined(); expect(tabsValueOf(undefined)).toBeUndefined(); expect(tabsValueOf("weekly")).toBe("weekly");
    expect(Tabs({ value: "  weekly  " }).props.value).toBe("weekly"); expect(TabsTrigger({ value: "  weekly  ", children: "Weekly" }).props.value).toBe("weekly"); expect(TabsContent({ value: "  weekly  ", children: "Weekly" }).props.value).toBe("weekly"); expect(Tabs({ value: "weekly" }).props.value).toBe(TabsTrigger({ value: "  weekly  ", children: "Weekly" }).props.value);
    expect(Tabs({ value: "   ", defaultValue: "daily" }).props.value).toBe("   "); expect(Tabs({ value: "   ", defaultValue: "  daily  " }).props.defaultValue).toBe("daily"); expect(TabsTrigger({ value: "   ", children: "Blank" }).props.value).toBe("   ");
  });
});
