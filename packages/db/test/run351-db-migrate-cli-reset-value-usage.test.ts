import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migrate-cli-reset-value-usage", () => {
  test("db-migrate-cli-reset-value-usage", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8");
    expect(source).toContain("usage: migrate");
    expect(source).toContain("runCli");
    expect(source).toContain("parseArgs");
  });
});
