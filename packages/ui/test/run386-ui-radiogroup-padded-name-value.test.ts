import { describe, expect, test } from "vitest";
import { RadioGroup, RadioGroupItem, radioGroupFieldOf } from "../src/components/RadioGroup.tsx";

describe("ui-radiogroup-padded-name-value", () => {
  test("ui-radiogroup-padded-name-value", () => {
    expect(radioGroupFieldOf("  cadence  ")).toBe("cadence"); expect(radioGroupFieldOf("  weekly  ")).toBe("weekly");
    expect(radioGroupFieldOf("   ")).toBeUndefined(); expect(radioGroupFieldOf(undefined)).toBeUndefined(); expect(radioGroupFieldOf("weekly")).toBe("weekly");
    const propsOf = (el: unknown) => (el as { props: { value?: string | null; defaultValue?: string; children?: [{ props: { value?: string } }, unknown] } }).props;
    const itemValueOf = (value: string) => propsOf(RadioGroupItem({ value, children: "Weekly" })).children![0].props.value;
    expect(propsOf(RadioGroup({ value: "  weekly  ", children: null })).value).toBe("weekly"); expect(itemValueOf("  weekly  ")).toBe("weekly"); expect(propsOf(RadioGroup({ value: "weekly", children: null })).value).toBe(itemValueOf("  weekly  ")); expect(itemValueOf("   ")).toBe("   ");
    expect(propsOf(RadioGroup({ value: "   ", defaultValue: "daily", children: null })).value).toBe("   "); expect(propsOf(RadioGroup({ value: "   ", defaultValue: "  daily  ", children: null })).defaultValue).toBe("daily");
    expect(radioGroupFieldOf(null)).toBeNull();
  });
});
