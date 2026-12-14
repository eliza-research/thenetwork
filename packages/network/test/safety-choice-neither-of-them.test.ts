import { describe, expect, it } from "vitest";
import { checkInSafetyChoice } from "../src/reports.ts";

describe("neither of them safety choice", () => {
  it("reads neither of them/those as declining, like neither one", () => {
    expect(checkInSafetyChoice("neither of them").declines).toBe(true);
    expect(checkInSafetyChoice("neither of those").declines).toBe(true);
    expect(checkInSafetyChoice("neither one").declines).toBe(true);
    expect(checkInSafetyChoice("both of them")).toMatchObject({ report: true, block: true, declines: false });
  });

  it("keeps other neither objects unread as a decline", () => {
    expect(checkInSafetyChoice("neither of us").declines).toBe(false);
  });
});
