import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-jury-duty-this-week", () => {
  test("ooo-on-jury-duty-this-week", () => {
    expect(isOutOfOfficeMessage({ text: "On jury duty this week" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
