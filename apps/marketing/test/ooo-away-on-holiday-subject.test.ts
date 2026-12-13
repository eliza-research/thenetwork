import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo away on holiday subject", () => {
  test("ooo away on holiday subject", () => {
    expect(isOutOfOfficeMessage({ subject: "Away on holiday until Monday" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "Out sick today" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "On vacation until Monday" })).toBe(true);
  });
});
