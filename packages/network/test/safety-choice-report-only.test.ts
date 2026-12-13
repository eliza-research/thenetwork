import { describe, expect, it } from "vitest";
import { checkInSafetyChoice } from "../src/reports.ts";

describe("report-only safety choice", () => {
  it("honours don't block, just report as report without block", () => {
    expect(checkInSafetyChoice("don't block, just report")).toMatchObject({ report: true, block: false, declines: false });
    expect(checkInSafetyChoice("report, don't block")).toMatchObject({ report: true, block: false });
    expect(checkInSafetyChoice("no block, just report")).toMatchObject({ report: true, block: false });
  });

  it("keeps block-only, decline and both forms as they were", () => {
    expect(checkInSafetyChoice("don't report, just block")).toMatchObject({ report: false, block: true });
    expect(checkInSafetyChoice("don't block")).toMatchObject({ report: false, block: false, declines: true });
    expect(checkInSafetyChoice("both")).toMatchObject({ report: true, block: true, declines: false });
    expect(checkInSafetyChoice("neither").declines).toBe(true);
  });

  it("reads neither report nor block as declining both", () => {
    expect(checkInSafetyChoice("neither report nor block")).toMatchObject({ report: false, block: false, declines: true });
    expect(checkInSafetyChoice("neither block nor report")).toMatchObject({ report: false, block: false, declines: true });
    expect(checkInSafetyChoice("neither report or block")).toMatchObject({ report: false, block: false, declines: true });
    expect(checkInSafetyChoice("neither block or report")).toMatchObject({ report: false, block: false, declines: true });
  });
});
