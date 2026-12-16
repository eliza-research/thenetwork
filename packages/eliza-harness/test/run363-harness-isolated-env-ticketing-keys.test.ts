import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-ticketing-keys", () => {
  test("harness-isolated-env-ticketing-keys", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("EVENTBRITE_API_KEY");
    expect(source).toContain("isolatedEnv");
  });
});
