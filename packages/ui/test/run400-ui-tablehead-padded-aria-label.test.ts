import { describe, expect, test } from "vitest";
import { tableHeadLabelOf } from "../src/components/Table.tsx";

describe("ui-tablehead-padded-aria-label", () => {
  test("ui-tablehead-padded-aria-label", () => {
    expect(tableHeadLabelOf("  Name column  ")).toBe("Name column");
    expect(tableHeadLabelOf("   ")).toBeUndefined(); expect(tableHeadLabelOf(undefined)).toBeUndefined(); expect(tableHeadLabelOf("Name column")).toBe("Name column");
  });
});
