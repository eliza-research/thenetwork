import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-queue-secrets", () => {
  test("harness-isolated-env-queue-secrets", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("RABBITMQ_DEFAULT_PASS"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
