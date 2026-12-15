import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-slice-explorer-sql-into", () => {
  test("ui-slice-explorer-sql-into", () => {
    { const source = readFileSync(new URL("../src/components/console/SliceExplorer.tsx", import.meta.url), "utf8"); expect(source).toContain("into|pg_sleep"); }
    { expect(source).toContain("validateReadOnlySql"); }
  });
});
