import { describe, expect, test } from "vitest";
import { radioGroupLabelOf } from "../src/components/RadioGroup.tsx";

describe("ui-radiogroup-padded-aria-label", () => {
  test("ui-radiogroup-padded-aria-label", () => {
    expect(radioGroupLabelOf("  Pick one  ")).toBe("Pick one");
    expect(radioGroupLabelOf("   ")).toBeUndefined(); expect(radioGroupLabelOf(undefined)).toBeUndefined(); expect(radioGroupLabelOf("Pick one")).toBe("Pick one");
  });
});
