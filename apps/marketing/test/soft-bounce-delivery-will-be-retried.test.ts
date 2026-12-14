import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-delivery-will-be-retried", () => {
  test("soft-bounce-delivery-will-be-retried", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Delivery will be retried" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
