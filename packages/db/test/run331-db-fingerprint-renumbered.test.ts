import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { RENUMBERED } from "../migrate.ts";

describe("db-fingerprint-renumbered", () => {
  test("db-fingerprint-renumbered", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("JSON.stringify(RENUMBERED)");
    expect(RENUMBERED.length).toBeGreaterThan(0);
  });
});
