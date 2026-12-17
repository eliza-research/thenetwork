import { describe, expect, test } from "vitest";
import { tableRowLabelOf } from "../src/components/Table.tsx";

describe("ui-tablerow-padded-aria-label", () => {
  test("ui-tablerow-padded-aria-label", () => {
    expect(tableRowLabelOf("  Member row  ")).toBe("Member row");
    expect(tableRowLabelOf("   ")).toBeUndefined(); expect(tableRowLabelOf(undefined)).toBeUndefined(); expect(tableRowLabelOf("Member row")).toBe("Member row");
  });
});
