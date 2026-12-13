import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo maternity leave subject", () => {
  test("ooo maternity leave subject", () => {
    expect(isOutOfOfficeMessage({ subject: "On maternity leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "On paternity leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "On leave" })).toBe(true);
  });
});
