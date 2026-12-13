import { describe, expect, it } from "vitest";
import { EFFORT_TABLE, effortOverlay } from "../src/levers.ts";
describe("EFFORT_TABLE", () => {
  it("mutating the exported table does not change overlays", () => {
    const row = EFFORT_TABLE[0] as { effortIndex: number; engine: { judge: { topK: number } } };
    expect(() => { row.effortIndex = 99; }).toThrow();
    expect(() => { row.engine.judge.topK = 99; }).toThrow();
    expect(effortOverlay([], 0).effortIndex).toBe(1);
  });
});
