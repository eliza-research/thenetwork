import { describe, expect, test } from "vitest";
import { checkInSafetyChoice } from "../src/reports.ts";

describe("checkInSafetyChoice gerund forms", () => {
  test("blocking, reporting and flagging read like block, report and flag", () => {
    expect(checkInSafetyChoice("blocking him please")).toMatchObject({ block: true, namesChoice: true });
    expect(checkInSafetyChoice("reporting him")).toMatchObject({ report: true, namesChoice: true });
    expect(checkInSafetyChoice("flagging him")).toMatchObject({ report: true, namesChoice: true });
    expect(checkInSafetyChoice("reporting and blocking him")).toMatchObject({ report: true, block: true });
  });

  test("a refusal and a past-tense statement are unchanged", () => {
    expect(checkInSafetyChoice("not reporting him, just blocking him")).toMatchObject({ report: false, block: true });
    expect(checkInSafetyChoice("he blocked me")).toMatchObject({ report: false, block: false, namesChoice: false });
  });
});
