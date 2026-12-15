import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("sim-channel-broken-failure-rate", () => {
  test("sim-channel-broken-failure-rate", () => {
    { const source = readFileSync(new URL("../src/channel.ts", import.meta.url), "utf8"); expect(source).toContain("Math.max(0, Math.min(1, opts.failureRate))"); }
    { expect(source).toContain("failureRate"); }
  });
});
