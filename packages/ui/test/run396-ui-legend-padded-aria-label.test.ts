import { describe, expect, test } from "vitest";
import { legendLabelOf } from "../src/components/console/Legend.tsx";

describe("ui-legend-padded-aria-label", () => {
  test("ui-legend-padded-aria-label", () => {
    expect(legendLabelOf("  Map layers  ")).toBe("Map layers");
    expect(legendLabelOf("   ")).toBeUndefined(); expect(legendLabelOf(undefined)).toBeUndefined(); expect(legendLabelOf("Map layers")).toBe("Map layers");
  });
});
