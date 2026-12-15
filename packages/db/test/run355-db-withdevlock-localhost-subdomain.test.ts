import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-withdevlock-localhost-subdomain", () => {
  test("db-withdevlock-localhost-subdomain", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("endsWith(\".localhost\")"); }
    { expect(source).toContain("withDevMigrationLock"); }
  });
});
