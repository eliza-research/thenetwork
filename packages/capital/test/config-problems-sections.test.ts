import { describe, expect, it } from "vitest";
import { capitalConfigProblems, resolveCapital } from "../src/config.ts";
describe("capital config problems", () => {
  it("reports a partial config instead of throwing", () => {
    expect(capitalConfigProblems({} as never)).toEqual(["config sections must be objects"]);
    expect(capitalConfigProblems(resolveCapital())).toEqual([]);
  });
  it("refuses a zero vouch period", () => {
    expect(() => resolveCapital({ levers: { vouch: { periodDays: 0 } } })).toThrow(/periodDays/);
  });
});
