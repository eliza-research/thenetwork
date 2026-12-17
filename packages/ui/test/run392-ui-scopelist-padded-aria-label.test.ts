import { describe, expect, test } from "vitest";
import { scopeListLabelOf } from "../src/components/ScopeList.tsx";

describe("ui-scopelist-padded-aria-label", () => {
  test("ui-scopelist-padded-aria-label", () => {
    expect(scopeListLabelOf("  Permissions  ")).toBe("Permissions");
    expect(scopeListLabelOf("   ")).toBeUndefined(); expect(scopeListLabelOf(undefined)).toBeUndefined(); expect(scopeListLabelOf("Permissions")).toBe("Permissions");
  });
});
