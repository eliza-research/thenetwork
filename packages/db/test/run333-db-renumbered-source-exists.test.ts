import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { migrations, RENUMBERED } from "../migrate.ts";

describe("db-renumbered-source-exists", () => {
  test("db-renumbered-source-exists", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("no source may still exist"); expect(migrations().length).toBeGreaterThan(100); expect(RENUMBERED.length).toBeGreaterThan(0);
    expect(migrations()[0]?.id).toBe("0001_network_schema");
  });
});
