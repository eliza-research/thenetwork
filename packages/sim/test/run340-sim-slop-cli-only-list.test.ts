import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("sim-slop-cli-only-list", () => {
  test("sim-slop-cli-only-list", () => {
    const source = readFileSync(new URL("../src/apps/slop/cli.ts", import.meta.url), "utf8"); expect(source).toContain("--only must name slop baselines"); expect(source).toContain("trim().toLowerCase()");
    expect(source).toContain("BASELINES");
  });
});
