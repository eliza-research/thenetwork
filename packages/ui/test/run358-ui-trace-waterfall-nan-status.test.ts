import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-trace-waterfall-nan-status", () => {
  test("ui-trace-waterfall-nan-status", () => {
    const source = readFileSync(new URL("../src/components/console/TraceWaterfall.tsx", import.meta.url), "utf8");
    expect(source).toContain("finiteStarts");
    expect(source).toContain("Number.isFinite(span.startMs)");
  });
});
