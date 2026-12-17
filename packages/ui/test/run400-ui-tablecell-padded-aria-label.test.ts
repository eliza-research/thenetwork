import { describe, expect, test } from "vitest";
import { tableCellLabelOf } from "../src/components/Table.tsx";

describe("ui-tablecell-padded-aria-label", () => {
  test("ui-tablecell-padded-aria-label", () => {
    expect(tableCellLabelOf("  Name value  ")).toBe("Name value");
    expect(tableCellLabelOf("   ")).toBeUndefined(); expect(tableCellLabelOf(undefined)).toBeUndefined(); expect(tableCellLabelOf("Name value")).toBe("Name value");
  });
});
