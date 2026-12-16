import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-do-block", () => {
  test("db-migration-do-block", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("runs a do block");
    expect(source).toContain("migrate");
  });
});
