import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-event-trigger", () => {
  test("db-migration-create-event-trigger", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates an event trigger"); }
    { expect(source).toContain("migrate"); }
  });
});
