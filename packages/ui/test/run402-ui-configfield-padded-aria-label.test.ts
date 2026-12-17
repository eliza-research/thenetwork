import { describe, expect, test } from "vitest";
import { configFieldLabelOf, configFieldRoleOf } from "../src/components/console/ConfigField.tsx";

describe("ui-configfield-padded-aria-label", () => {
  test("ui-configfield-padded-aria-label", () => {
    expect(configFieldLabelOf("  Matching config  ")).toBe("Matching config"); expect(configFieldRoleOf("Matching config", undefined)).toBe("region"); expect(configFieldRoleOf("   ", undefined)).toBeUndefined(); expect(configFieldRoleOf("Matching config", "group")).toBe("group");
    expect(configFieldLabelOf("   ")).toBeUndefined(); expect(configFieldLabelOf(undefined)).toBeUndefined(); expect(configFieldLabelOf("Matching config")).toBe("Matching config");
  });
});
