import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-alignment-peer-dependencies", () => {
  test("harness-alignment-peer-dependencies", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("peerDependencies"); }
    { expect(source).toContain("readDependencies"); }
  });
});
