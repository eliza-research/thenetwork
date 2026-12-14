import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-quit-calling-me", () => {
  test("hard-stop-quit-calling-me", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Quit calling me" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
