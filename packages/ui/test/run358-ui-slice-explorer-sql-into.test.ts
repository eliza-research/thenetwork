import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-slice-explorer-sql-into", () => {
  test("ui-slice-explorer-sql-into", () => {
    const source = readFileSync(new URL("../src/components/console/SliceExplorer.tsx", import.meta.url), "utf8");
    expect(source).toContain("pg_sleep\\w*");
    expect(source).toContain("dblink\\w*");
    expect(source).toContain("lo_(?:import|export|unlink)\\w*");
    expect(source).toContain("validateReadOnlySql");
  });
});
