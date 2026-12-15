import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-docker-kube", () => {
  test("harness-isolated-env-docker-kube", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("DOCKER_HOST"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
