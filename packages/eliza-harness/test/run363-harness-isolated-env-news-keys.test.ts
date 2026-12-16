import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-news-keys", () => {
  test("harness-isolated-env-news-keys", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("NEWSAPI_KEY");
    expect(source).toContain("isolatedEnv");
  });
});
