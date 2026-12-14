import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-gen-output-kind", () => {
  test("harness-gen-output-kind", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("lstatSync(coreGen).isDirectory()"); expect(source).toContain("lstatSync(networkGen).isFile()");
    expect(source).toContain("buildBase");
  });
});
