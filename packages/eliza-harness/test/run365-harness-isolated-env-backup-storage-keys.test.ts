import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-backup-storage-keys", () => {
  test("harness-isolated-env-backup-storage-keys", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("WASABI_ACCESS_KEY");
    expect(source).toContain("isolatedEnv");
  });
});
