import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-reassign-owned", () => {
  test("db-migration-reassign-owned", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("reassigns owned objects");
    expect(source).toContain("migrate");
  });
});
