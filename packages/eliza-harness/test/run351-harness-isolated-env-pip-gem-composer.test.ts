import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-pip-gem-composer", () => {
  test("harness-isolated-env-pip-gem-composer", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("PIP_INDEX_URL"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
