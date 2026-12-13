import { describe, expect, test } from "vitest";
import { isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo sabbatical fmla subject", () => {
  test("sabbatical and FMLA subjects are out of office", () => {
    expect(isOutOfOfficeMessage({ subject: "On sabbatical until June" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "Out on FMLA" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "On vacation" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "Sabbatical policy question" })).toBe(false);
  });
});
