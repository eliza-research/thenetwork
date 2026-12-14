import { describe, expect, test } from "vitest";
import { DataTable } from "../src/components/console/DataTable.tsx";

describe("ui-datatable-empty-with-rows", () => {
  test("ui-datatable-empty-with-rows", () => {
    expect(JSON.stringify(DataTable({ columns: [{ key: "a", label: "A" }], empty: "Nothing logged.", children: "a row" }))).not.toContain("Nothing logged.");
    expect(JSON.stringify(DataTable({ columns: [{ key: "a", label: "A" }], empty: "Nothing logged." }))).toContain("Nothing logged.");
  });
});
