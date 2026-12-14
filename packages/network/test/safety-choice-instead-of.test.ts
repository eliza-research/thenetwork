import { describe, expect, it } from "vitest";
import { checkInSafetyChoice } from "../src/reports.ts";

describe("instead-of safety choice", () => {
  it("reads 'block instead of report' as block only, not a report", () => {
    expect(checkInSafetyChoice("just block instead of report")).toMatchObject({ report: false, block: true, declines: false });
    expect(checkInSafetyChoice("instead of report, block")).toMatchObject({ report: false, block: true });
    expect(checkInSafetyChoice("I'd rather block than report")).toMatchObject({ report: false, block: true });
  });

  it("keeps the reverse preference and plain forms as they were", () => {
    expect(checkInSafetyChoice("just report instead of block")).toMatchObject({ report: true, block: false });
    expect(checkInSafetyChoice("don't report, just block")).toMatchObject({ report: false, block: true });
    expect(checkInSafetyChoice("both")).toMatchObject({ report: true, block: true, declines: false });
    expect(checkInSafetyChoice("neither").declines).toBe(true);
  });
});
