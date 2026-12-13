import { describe, expect, it } from "vitest";
import { checkInSafetyChoice } from "../src/reports.ts";
describe("checkInSafetyChoice both/neither sibling forms", () => {
  it("reads both of those/these as report and block", () => {
    expect(checkInSafetyChoice("both of those")).toMatchObject({ report: true, block: true });
    expect(checkInSafetyChoice("both of these")).toMatchObject({ report: true, block: true });
    expect(checkInSafetyChoice("both of them")).toMatchObject({ report: true, block: true });
  });
  it("reads neither thanks and none of them as declining", () => {
    expect(checkInSafetyChoice("neither thanks")).toMatchObject({ report: false, block: false, declines: true });
    expect(checkInSafetyChoice("none of them")).toMatchObject({ report: false, block: false, declines: true });
  });
  it("controls: an unrelated answer names no choice", () => {
    expect(checkInSafetyChoice("it was fine")).toMatchObject({ report: false, block: false, declines: false });
  });
});
