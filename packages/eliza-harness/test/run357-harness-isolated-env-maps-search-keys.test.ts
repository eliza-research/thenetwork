import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-maps-search-keys", () => {
  test("harness-isolated-env-maps-search-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("MAPBOX_ACCESS_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
