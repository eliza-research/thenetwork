import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-call-procedure", () => {
  test("db-migration-call-procedure", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("calls a procedure");
    expect(source).toContain("migrate");
  });
});
