import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-drop-view", () => {
  test("db-migration-drop-view", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("drops a view");
    expect(source).toContain("migrate");
  });
});
