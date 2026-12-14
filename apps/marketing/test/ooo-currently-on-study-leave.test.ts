import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-currently-on-study-leave", () => {
  test("ooo-currently-on-study-leave", () => {
    expect(isOutOfOfficeMessage({ text: "Currently on study leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
