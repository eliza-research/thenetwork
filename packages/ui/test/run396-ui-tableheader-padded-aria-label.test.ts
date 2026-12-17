import { describe, expect, test } from "vitest";
import { tableHeaderLabelOf } from "../src/components/Table.tsx";

describe("ui-tableheader-padded-aria-label", () => {
  test("ui-tableheader-padded-aria-label", () => {
    expect(tableHeaderLabelOf("  Column names  ")).toBe("Column names");
    expect(tableHeaderLabelOf("   ")).toBeUndefined(); expect(tableHeaderLabelOf(undefined)).toBeUndefined(); expect(tableHeaderLabelOf("Column names")).toBe("Column names");
  });
});
