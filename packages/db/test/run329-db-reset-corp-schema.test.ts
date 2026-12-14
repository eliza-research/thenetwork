import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-reset-corp-schema", () => {
  test("db-reset-corp-schema", () => {
    const text = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8");
    expect(text).toContain("drop schema if exists corp cascade"); expect(text).toContain("drop schema if exists network cascade");
  });
});
