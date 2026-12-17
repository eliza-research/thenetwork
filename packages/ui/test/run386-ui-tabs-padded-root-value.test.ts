import { describe, expect, test } from "vitest";
import { Tabs, TabsContent, TabsTrigger, tabsValueOf } from "../src/components/Tabs.tsx";

describe("ui-tabs-padded-root-value", () => {
  test("ui-tabs-padded-root-value", () => {
    expect(tabsValueOf("  weekly  ")).toBe("weekly"); expect(tabsValueOf("  daily  ")).toBe("daily");
    expect(tabsValueOf("   ")).toBeUndefined(); expect(tabsValueOf(undefined)).toBeUndefined(); expect(tabsValueOf("weekly")).toBe("weekly");
    const propsOf = (el: unknown) => (el as { props: { value?: string; defaultValue?: string } }).props;
    expect(propsOf(Tabs({ value: "  weekly  " })).value).toBe("weekly"); expect(propsOf(TabsTrigger({ value: "  weekly  ", children: "Weekly" })).value).toBe("weekly"); expect(propsOf(TabsContent({ value: "  weekly  ", children: "Weekly" })).value).toBe("weekly"); expect(propsOf(Tabs({ value: "weekly" })).value).toBe(propsOf(TabsTrigger({ value: "  weekly  ", children: "Weekly" })).value);
    expect(propsOf(Tabs({ value: "   ", defaultValue: "daily" })).value).toBe("   "); expect(propsOf(Tabs({ value: "   ", defaultValue: "  daily  " })).defaultValue).toBe("daily"); expect(propsOf(TabsTrigger({ value: "   ", children: "Blank" })).value).toBe("   ");
  });
});
