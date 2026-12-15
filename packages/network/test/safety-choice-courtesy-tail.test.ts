import { describe, expect, it } from "vitest";
import { checkInSafetyChoice } from "../src/reports.ts";

describe("safety choice courtesy tail", () => {
  it("reads both/neither of them with a courtesy tail like the bare forms", () => {
    expect(checkInSafetyChoice("both of them please")).toMatchObject({ report: true, block: true, declines: false });
    expect(checkInSafetyChoice("both of them thanks")).toMatchObject({ report: true, block: true, declines: false });
    expect(checkInSafetyChoice("neither of them please").declines).toBe(true);
    expect(checkInSafetyChoice("neither of those thank you").declines).toBe(true);
    expect(checkInSafetyChoice("neither one please").declines).toBe(true);
  });

  it("keeps the bare forms and other objects as they were", () => {
    expect(checkInSafetyChoice("both of them")).toMatchObject({ report: true, block: true, declines: false });
    expect(checkInSafetyChoice("both please")).toMatchObject({ report: true, block: true, declines: false });
    expect(checkInSafetyChoice("neither please").declines).toBe(true);
    expect(checkInSafetyChoice("both of us please")).toMatchObject({ report: false, block: false, declines: false });
    expect(checkInSafetyChoice("neither of us please").declines).toBe(false);
  });
});
