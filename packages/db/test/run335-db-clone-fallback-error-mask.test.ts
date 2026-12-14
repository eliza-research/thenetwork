import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-clone-fallback-error-mask", () => {
  test("db-clone-fallback-error-mask", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("catch (fallbackError)"); expect(source).toContain("cause ??= fallbackError"); expect(source).toContain("throw templateError");
    expect(source).toContain("cloneTestDb");
  });
});
