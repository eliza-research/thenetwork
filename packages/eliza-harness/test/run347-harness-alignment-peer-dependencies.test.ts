import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-alignment-peer-dependencies", () => {
  test("harness-alignment-peer-dependencies", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    const read = source.slice(source.indexOf("function readDependencies"), source.indexOf("function assertRuntimeAlignment"));
    expect(read).toContain("parsed.peerDependencies");
    expect(read).toContain("exactPeers");
    expect(read).toContain("...parsed.dependencies");
  });
});
