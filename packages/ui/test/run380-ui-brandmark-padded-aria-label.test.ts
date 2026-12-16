import { describe, expect, test } from "vitest";
import { brandMarkLabelOf } from "../src/components/BrandMark.tsx";

describe("ui-brandmark-padded-aria-label", () => {
  test("ui-brandmark-padded-aria-label", () => {
    expect(brandMarkLabelOf("  peon.biz  ")).toBe("peon.biz");
    expect(brandMarkLabelOf("   ")).toBeUndefined(); expect(brandMarkLabelOf(undefined)).toBeUndefined(); expect(brandMarkLabelOf("peon.biz")).toBe("peon.biz");
  });
});
