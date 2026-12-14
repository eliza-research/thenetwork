import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-delivery-deferred", () => {
  test("soft-bounce-delivery-deferred", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Delivery deferred" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
