import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("sim-engine-adapter-seed-nonfinite", () => {
  test("sim-engine-adapter-seed-nonfinite", () => {
    const source = readFileSync(new URL("../src/engineAdapter.ts", import.meta.url), "utf8"); expect(source).toContain("Number.isFinite(opts.seed)");
    expect(source).toContain("createEngine");
  });
});
