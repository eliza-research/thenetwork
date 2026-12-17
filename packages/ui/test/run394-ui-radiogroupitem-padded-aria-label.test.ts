import { describe, expect, test } from "vitest";
import { radioGroupItemLabelOf } from "../src/components/RadioGroup.tsx";

describe("ui-radiogroupitem-padded-aria-label", () => {
  test("ui-radiogroupitem-padded-aria-label", () => {
    expect(radioGroupItemLabelOf("  Saturday option  ")).toBe("Saturday option");
    expect(radioGroupItemLabelOf("   ")).toBeUndefined(); expect(radioGroupItemLabelOf(undefined)).toBeUndefined(); expect(radioGroupItemLabelOf("Saturday option")).toBe("Saturday option");
  });
});
