import { describe, expect, test } from "vitest";
import { iconLabelOf } from "../src/components/Icon.tsx";

describe("ui-icon-padded-label", () => {
  test("ui-icon-padded-label", () => {
    expect(iconLabelOf("  Next  ")).toBe("Next");
    expect(iconLabelOf("Next")).toBe("Next"); expect(iconLabelOf("   ")).toBeUndefined(); expect(iconLabelOf(undefined)).toBeUndefined();
  });
});
