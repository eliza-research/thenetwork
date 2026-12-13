import { describe, expect, test } from "vitest";
import { isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo away from desk subject", () => {
  test("away from my desk subject is out of office", () => {
    expect(isOutOfOfficeMessage({ subject: "Away from my desk" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "Away from the office" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "Desk setup question" })).toBe(false);
  });
});
