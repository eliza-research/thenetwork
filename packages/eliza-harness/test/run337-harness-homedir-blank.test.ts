import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-homedir-blank", () => {
  test("harness-homedir-blank", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("cannot locate a home directory");
    expect(source).toContain("NETWORK_ELIZA_DIR");
  });
});
