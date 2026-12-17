import { describe, expect, test } from "vitest";
import { checkboxIdOf } from "../src/components/Checkbox.tsx";

describe("ui-checkbox-padded-id", () => {
  test("ui-checkbox-padded-id", () => {
    expect(checkboxIdOf("  consent  ")).toBe("consent");
    expect(checkboxIdOf("   ")).toBeUndefined(); expect(checkboxIdOf(undefined)).toBeUndefined(); expect(checkboxIdOf("consent")).toBe("consent");
  });
});
