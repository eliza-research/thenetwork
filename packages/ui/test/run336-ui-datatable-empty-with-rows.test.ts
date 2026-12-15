import { describe, expect, test } from "vitest";
import { DataTable } from "../src/components/console/DataTable.tsx";
import { createElement, Fragment } from "react";

describe("ui-datatable-empty-with-rows", () => {
  test("ui-datatable-empty-with-rows", () => {
    expect(JSON.stringify(DataTable({ columns: [{ key: "a", label: "A" }], empty: "Nothing logged.", children: "a row" }))).not.toContain("Nothing logged.");
    expect(JSON.stringify(DataTable({ columns: [{ key: "a", label: "A" }], empty: "Nothing logged." }))).toContain("Nothing logged."); expect(JSON.stringify(DataTable({ columns: [{ key: "a", label: "A" }], empty: "Nothing logged.", children: [false, null] }))).toContain("Nothing logged."); expect(JSON.stringify(DataTable({ columns: [{ key: "a", label: "A" }], empty: "Nothing logged.", children: createElement(Fragment, null, null) }))).toContain("Nothing logged.");
  });
});
