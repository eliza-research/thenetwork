import { describe, expect, test } from "vitest";
import { legendItemLabelOf } from "../src/components/console/Legend.tsx";

describe("ui-legenditem-padded-aria-label", () => {
  test("ui-legenditem-padded-aria-label", () => {
    expect(legendItemLabelOf("  Layer choice  ")).toBe("Layer choice");
    expect(legendItemLabelOf("   ")).toBeUndefined(); expect(legendItemLabelOf(undefined)).toBeUndefined(); expect(legendItemLabelOf("Layer choice")).toBe("Layer choice");
  });
});
