import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { RENUMBERED } from "../migrate.ts";

describe("db-renumbered-orphan-cleanup", () => {
  test("db-renumbered-orphan-cleanup", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("delete from public.__migrations");
    expect(RENUMBERED.length).toBeGreaterThan(0);
  });
});
