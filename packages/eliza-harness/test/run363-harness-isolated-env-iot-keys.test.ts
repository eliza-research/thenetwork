import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-iot-keys", () => {
  test("harness-isolated-env-iot-keys", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("SMARTTHINGS_TOKEN");
    expect(source).toContain("isolatedEnv");
  });
});
