import { describe, expect, test } from "vitest";
import { migrations } from "../migrate.ts";
import { readFileSync } from "node:fs";

describe("db-migrations-baseline-kind", () => {
  test("db-migrations-baseline-kind", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("is not a regular file"); expect(source).toContain("statSync(m.file).isFile()");
    expect(migrations().map(m => m.id)).toContain("0001_network_schema");
  });
});
