import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { applySchema } from "../dev-pg.ts";

describe("db-applyschema-return-result", () => {
  test("db-applyschema-return-result", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("return migrate(url, opts)");
    expect(typeof applySchema).toBe("function");
  });
});
