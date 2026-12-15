import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-backup-keys", () => {
  test("harness-isolated-env-backup-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("RESTIC_PASSWORD"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
