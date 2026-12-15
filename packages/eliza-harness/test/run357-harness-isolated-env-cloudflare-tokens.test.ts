import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-cloudflare-tokens", () => {
  test("harness-isolated-env-cloudflare-tokens", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("CLOUDFLARE_API_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
