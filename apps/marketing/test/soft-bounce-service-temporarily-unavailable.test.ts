import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-service-temporarily-unavailable", () => {
  test("soft-bounce-service-temporarily-unavailable", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Service temporarily unavailable" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
