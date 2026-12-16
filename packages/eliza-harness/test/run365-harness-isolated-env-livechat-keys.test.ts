import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-livechat-keys", () => {
  test("harness-isolated-env-livechat-keys", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("INTERCOM_ACCESS_TOKEN");
    expect(source).toContain("isolatedEnv");
  });
});
