import { describe, expect, test } from "vitest";
import { tableLabelOf } from "../src/components/Table.tsx";

describe("ui-table-padded-aria-label", () => {
  test("ui-table-padded-aria-label", () => {
    expect(tableLabelOf("  Members  ")).toBe("Members");
    expect(tableLabelOf("   ")).toBeUndefined(); expect(tableLabelOf(undefined)).toBeUndefined(); expect(tableLabelOf("Members")).toBe("Members");
  });
});
