import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { pinProblems } from "../src/checkout.ts";

describe("harness-pinproblems-alignment-masks", () => {
  test("harness-pinproblems-alignment-masks", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    expect(source).toContain("if (!existsSync(at.root)) return problems;");
    expect(source).toContain("pinProblems");
    process.env.NETWORK_ELIZA_SOURCE = "-x";
    try { expect(pinProblems({ offline: true }).join("\n")).toContain("NETWORK_ELIZA_SOURCE"); } finally { delete process.env.NETWORK_ELIZA_SOURCE; }
  });
});
