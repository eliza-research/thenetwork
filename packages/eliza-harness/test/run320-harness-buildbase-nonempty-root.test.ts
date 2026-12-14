import { describe, expect, test } from "vitest";
import { prepare } from "../src/checkout.ts"; import { mkdtempSync, writeFileSync, existsSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";

describe("harness-buildbase-nonempty-root", () => {
  test("harness-buildbase-nonempty-root", async () => {
    const root = mkdtempSync(join(tmpdir(), "keep-"));
    writeFileSync(join(root, "keep.txt"), "mine");
    process.env.NETWORK_ELIZA_DIR = root;
    await expect(prepare()).rejects.toThrow();
    expect(existsSync(join(root, "keep.txt"))).toBe(true);
    delete process.env.NETWORK_ELIZA_DIR;
  });
});
