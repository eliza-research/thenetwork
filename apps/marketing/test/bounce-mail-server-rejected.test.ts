import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce mail server rejected", () => {
  test("bounce mail server rejected", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Mail server rejected the message" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "The address is invalid" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox unavailable" }).kind).toBe("hard_bounce");
  });
});
