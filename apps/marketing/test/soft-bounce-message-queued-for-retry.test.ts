import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-message-queued-for-retry", () => {
  test("soft-bounce-message-queued-for-retry", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Message queued for retry" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
