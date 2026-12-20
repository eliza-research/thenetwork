import { describe, expect, it, vi } from "vitest";
import { parseSeedRange } from "../clef-fit.ts";

describe("clef synth --seeds", () => {
  it("reads single seeds and ranges", () => {
    expect(parseSeedRange("1-3")).toEqual([1, 2, 3]);
    expect(parseSeedRange("1,3-5, 8")).toEqual([1, 3, 4, 5, 8]);
    expect(parseSeedRange("0")).toEqual([0]);
  });

  it("refuses a reversed, negative or fractional range instead of reading other seeds", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const bad of ["3-1", "-5", "1-0", "1.5-3", "abc"]) {
      expect(() => parseSeedRange(bad), bad).toThrow("exit");
    }
    exit.mockRestore();
  });
});
