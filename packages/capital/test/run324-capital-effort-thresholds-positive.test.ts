import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("capital-effort-thresholds-positive", () => {
  test("capital-effort-thresholds-positive", () => {
    expect(() => resolveCapital({ levers: { effortThresholds: [-30, -20, -10] } } as never)).toThrow(); expect(() => resolveCapital({ levers: { effortThresholds: [0, 45, 120] } } as never)).toThrow();
    expect(resolveCapital().levers.effortThresholds).toEqual([15, 45, 120]);
  });
});
