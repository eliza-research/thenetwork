import { describe, expect, test } from "vitest";
import { checkboxFieldOf } from "../src/components/Checkbox.tsx";

describe("ui-checkbox-padded-name-value", () => {
  test("ui-checkbox-padded-name-value", () => {
    expect(checkboxFieldOf("  agree  ")).toBe("agree"); expect(checkboxFieldOf("  yes  ")).toBe("yes");
    expect(checkboxFieldOf("   ")).toBeUndefined(); expect(checkboxFieldOf(undefined)).toBeUndefined(); expect(checkboxFieldOf("agree")).toBe("agree");
  });
});
