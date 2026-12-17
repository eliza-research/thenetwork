import { describe, expect, test } from "vitest";
import { dataTableLabelOf } from "../src/components/console/DataTable.tsx";

describe("ui-datatable-padded-aria-label", () => {
  test("ui-datatable-padded-aria-label", () => {
    expect(dataTableLabelOf("  Audit records  ")).toBe("Audit records");
    expect(dataTableLabelOf("   ")).toBeUndefined(); expect(dataTableLabelOf(undefined)).toBeUndefined(); expect(dataTableLabelOf("Audit records")).toBe("Audit records");
  });
});
