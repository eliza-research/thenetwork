import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-datatable-blank-column-label", () => {
  test("ui-datatable-blank-column-label", () => {
    { const source = readFileSync(new URL("../src/components/console/DataTable.tsx", import.meta.url), "utf8"); expect(source).toContain("column.label.trim()"); }
    { expect(source).toContain("DataTable"); }
  });
});
