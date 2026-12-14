import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-devpg-pg-env-scrub", () => {
  test("db-devpg-pg-env-scrub", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("key.startsWith(\"PG\")");
    expect(source).toContain("spawnProcess");
  });
});
