import { describe, expect, test } from "vitest";
import { checkboxLabelOf } from "../src/components/Checkbox.tsx";

describe("ui-checkbox-padded-aria-label", () => {
  test("ui-checkbox-padded-aria-label", () => {
    expect(checkboxLabelOf("  Email me  ")).toBe("Email me");
    expect(checkboxLabelOf("Email me")).toBe("Email me"); expect(checkboxLabelOf("   ")).toBeUndefined(); expect(checkboxLabelOf(undefined)).toBeUndefined();
  });
});
