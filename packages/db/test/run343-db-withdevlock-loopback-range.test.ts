import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-withdevlock-loopback-range", () => {
  test("db-withdevlock-loopback-range", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("127\\\\."); }
    { expect(source).toContain("withDevMigrationLock"); }
  });
});
