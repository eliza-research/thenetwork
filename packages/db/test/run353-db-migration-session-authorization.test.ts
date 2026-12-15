import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-session-authorization", () => {
  test("db-migration-session-authorization", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("sets the session authorization"); }
    { expect(source).toContain("migrate"); }
  });
});
