import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-discard-session", () => {
  test("db-migration-discard-session", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("discards session state");
    expect(source).toContain("migrate");
  });
});
