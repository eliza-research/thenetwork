import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-quit-writing-to-me", () => {
  test("hard-stop-quit-writing-to-me", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Quit writing to me" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
