import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo on holiday subject", () => {
  test("ooo on holiday subject", () => {
    expect(isOutOfOfficeMessage({ subject: "On holiday until Monday" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "On vacation until Monday" })).toBe(true);
  });
});
