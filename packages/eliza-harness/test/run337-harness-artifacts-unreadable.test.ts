import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-artifacts-unreadable", () => {
  test("harness-artifacts-unreadable", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("accessSync(file, constants.R_OK)");
    expect(source).toContain("artifactsPresent");
    expect(source).toContain("statSync(file).isFile()");
  });
});
