import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-copy-program", () => {
  test("db-migration-copy-program", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8");
    expect(source).toContain("copies to or from a program");
    expect(source).toContain("migrate");
    expect(source).toContain("program");
  });
});
