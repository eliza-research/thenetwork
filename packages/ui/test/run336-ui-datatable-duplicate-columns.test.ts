import { describe, expect, test } from "vitest";
import { DataTable } from "../src/components/console/DataTable.tsx";

describe("ui-datatable-duplicate-columns", () => {
  test("ui-datatable-duplicate-columns", () => {
    const out = JSON.stringify(DataTable({ columns: [{ key: "a", label: "Alpha" }, { key: "a", label: "Again" }, { key: "b", label: "Beta" }] })); expect(out).toContain("Alpha"); expect(out).not.toContain("Again"); expect(out).toContain("Beta");
    const ok = JSON.stringify(DataTable({ columns: [{ key: "a", label: "Alpha" }] })); expect(ok).toContain("Alpha"); const empty = JSON.stringify(DataTable({ columns: [{ key: "a", label: "Alpha" }, { key: "a", label: "Again" }, { key: "b", label: "Beta" }], empty: "Nothing logged." })); expect(empty).toContain('"colSpan":2'); expect(empty).not.toContain('"colSpan":3');
  });
});
