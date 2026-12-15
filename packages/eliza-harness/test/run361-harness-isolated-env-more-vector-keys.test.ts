import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-more-vector-keys", () => {
  test("harness-isolated-env-more-vector-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("MILVUS_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
