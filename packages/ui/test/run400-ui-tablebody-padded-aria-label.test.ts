import { describe, expect, test } from "vitest";
import { tableBodyLabelOf } from "../src/components/Table.tsx";

describe("ui-tablebody-padded-aria-label", () => {
  test("ui-tablebody-padded-aria-label", () => {
    expect(tableBodyLabelOf("  Member rows  ")).toBe("Member rows");
    expect(tableBodyLabelOf("   ")).toBeUndefined(); expect(tableBodyLabelOf(undefined)).toBeUndefined(); expect(tableBodyLabelOf("Member rows")).toBe("Member rows");
  });
});
