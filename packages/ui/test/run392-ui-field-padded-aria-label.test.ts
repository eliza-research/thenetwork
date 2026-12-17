import { describe, expect, test } from "vitest";
import { fieldLabelOf, fieldRoleOf } from "../src/components/Field.tsx";

describe("ui-field-padded-aria-label", () => {
  test("ui-field-padded-aria-label", () => {
    expect(fieldLabelOf("  Phone field  ")).toBe("Phone field"); expect(fieldRoleOf("Phone field", undefined)).toBe("region"); expect(fieldRoleOf("   ", undefined)).toBeUndefined(); expect(fieldRoleOf("Phone field", "group")).toBe("group");
    expect(fieldLabelOf("   ")).toBeUndefined(); expect(fieldLabelOf(undefined)).toBeUndefined(); expect(fieldLabelOf("Phone field")).toBe("Phone field");
  });
});
