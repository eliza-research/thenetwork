import { describe, expect, test } from "vitest";
import { labelLabelOf } from "../src/components/Label.tsx";

describe("ui-label-padded-aria-label", () => {
  test("ui-label-padded-aria-label", () => {
    expect(labelLabelOf("  Phone number  ")).toBe("Phone number");
    expect(labelLabelOf("   ")).toBeUndefined(); expect(labelLabelOf(undefined)).toBeUndefined(); expect(labelLabelOf("Phone number")).toBe("Phone number");
  });
});
