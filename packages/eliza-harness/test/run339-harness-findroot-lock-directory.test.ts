import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-findroot-lock-directory", () => {
  test("harness-findroot-lock-directory", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("try { if (statSync(candidate).isFile()) return current; } catch {}");
    expect(source).toContain("findRepoRoot");
    expect(source).not.toContain("lstatSync(candidate)");
  });
});
