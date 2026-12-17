import { describe, expect, test } from "vitest";
import { RadioGroup, RadioGroupItem, radioGroupFieldOf } from "../src/components/RadioGroup.tsx";

describe("ui-radiogroup-padded-name-value", () => {
  test("ui-radiogroup-padded-name-value", () => {
    expect(radioGroupFieldOf("  cadence  ")).toBe("cadence"); expect(radioGroupFieldOf("  weekly  ")).toBe("weekly");
    expect(radioGroupFieldOf("   ")).toBeUndefined(); expect(radioGroupFieldOf(undefined)).toBeUndefined(); expect(radioGroupFieldOf("weekly")).toBe("weekly");
    const itemValueOf = (value: string) => (RadioGroupItem({ value, children: "Weekly" }).props.children as [{ props: { value?: string } }, unknown])[0].props.value;
    expect(RadioGroup({ value: "  weekly  ", children: null }).props.value).toBe("weekly"); expect(itemValueOf("  weekly  ")).toBe("weekly"); expect(RadioGroup({ value: "weekly", children: null }).props.value).toBe(itemValueOf("  weekly  ")); expect(itemValueOf("   ")).toBe("   ");
    expect(RadioGroup({ value: "   ", defaultValue: "daily", children: null }).props.value).toBe("   "); expect(RadioGroup({ value: "   ", defaultValue: "  daily  ", children: null }).props.defaultValue).toBe("daily");
  });
});
