import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { migrations } from "../migrate.ts";

describe("db-migrate-bom-text", () => {
  test("db-migrate-bom-text", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("\\uFEFF"); expect(migrations().length).toBeGreaterThan(100);
    expect(migrations()[0]?.id).toBe("0001_network_schema");
  });
});
