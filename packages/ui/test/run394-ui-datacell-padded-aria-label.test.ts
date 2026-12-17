import { describe, expect, test } from "vitest";
import { dataCellLabelOf } from "../src/components/console/DataTable.tsx";

describe("ui-datacell-padded-aria-label", () => {
  test("ui-datacell-padded-aria-label", () => {
    expect(dataCellLabelOf("  Record value  ")).toBe("Record value");
    expect(dataCellLabelOf("   ")).toBeUndefined(); expect(dataCellLabelOf(undefined)).toBeUndefined(); expect(dataCellLabelOf("Record value")).toBe("Record value");
  });
});
