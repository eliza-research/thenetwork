import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-disable-rls", () => {
  test("db-migration-disable-rls", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("disables row level security"); }
    { expect(source).toContain("migrate"); }
  });
});
