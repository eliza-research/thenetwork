import { describe, expect, test } from "vitest";
import { isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo parental annual subject", () => {
  test("parental, annual and holiday subjects are out of office", () => {
    expect(isOutOfOfficeMessage({ subject: "Out on parental leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "On annual leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "Away on holiday" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "On vacation" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "Holiday party question" })).toBe(false);
  });
});
