import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-quit-messaging-me", () => {
  test("hard-stop-quit-messaging-me", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Quit messaging me" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
