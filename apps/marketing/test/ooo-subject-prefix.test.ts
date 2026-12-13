import { describe, expect, test } from "vitest";
import { isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("isOutOfOfficeMessage subject prefixes", () => {
  test("gateway and reply prefixes do not hide an OOO subject", () => {
    expect(isOutOfOfficeMessage({ subject: "[EXTERNAL] Out of office" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "Re: Automatic reply: away" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "Fwd: OOO until Monday" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "Out of office" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "[EXTERNAL] Lunch tomorrow?" })).toBe(false);
  });
});
