import { describe, expect, it } from "vitest";
import { checkInSafetyChoice } from "../src/reports.ts";

describe("both of those safety choice", () => {
  it("reads both of those/these like both of them", () => {
    expect(checkInSafetyChoice("both of them")).toMatchObject({ report: true, block: true, declines: false });
    expect(checkInSafetyChoice("both of those")).toMatchObject({ report: true, block: true, declines: false });
    expect(checkInSafetyChoice("both of these")).toMatchObject({ report: true, block: true, declines: false });
    expect(checkInSafetyChoice("neither of these").declines).toBe(true);
  });

  it("keeps other both/neither objects unread", () => {
    expect(checkInSafetyChoice("both of us")).toMatchObject({ report: false, block: false, declines: false });
    expect(checkInSafetyChoice("neither of us").declines).toBe(false);
  });
});
