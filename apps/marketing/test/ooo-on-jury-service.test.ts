import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-jury-service", () => {
  test("ooo-on-jury-service", () => {
    expect(isOutOfOfficeMessage({ text: "On jury service" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
