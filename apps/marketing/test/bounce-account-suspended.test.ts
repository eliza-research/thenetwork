import { describe, expect, test } from "vitest";
import { classifyInboundMessage } from "../src/inbound-classifier.ts";

describe("hard bounce account notices", () => {
  test("suspended/disabled/not-found notices are hard bounces on email", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Recipient account is suspended." }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox not found." }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Unknown recipient." }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "sms", text: "my account is suspended, can you help?" }).kind).not.toBe("hard_bounce");
  });
});
