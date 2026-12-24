import { describe, expect, it } from "vitest";
import { checkInSafetyChoice } from "../src/reports.ts";

describe("no, just block safety choice", () => {
  it("a leading no before a named choice does not decline the choice it names", () => {
    expect(checkInSafetyChoice("no, just block")).toMatchObject({ report: false, block: true, declines: false });
    expect(checkInSafetyChoice("no, just report")).toMatchObject({ report: true, block: false, declines: false });
    expect(checkInSafetyChoice("no thanks, block him please")).toMatchObject({ report: false, block: true, declines: false });
  });

  it("a bare no or neither still declines, and both still asks for both", () => {
    expect(checkInSafetyChoice("no")).toMatchObject({ report: false, block: false, declines: true });
    expect(checkInSafetyChoice("neither").declines).toBe(true);
    expect(checkInSafetyChoice("don't block")).toMatchObject({ report: false, block: false, declines: true });
    expect(checkInSafetyChoice("both")).toMatchObject({ report: true, block: true, declines: false });
  });
});
