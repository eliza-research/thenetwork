import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-delivery-temporarily-delayed", () => {
  test("soft-bounce-delivery-temporarily-delayed", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Delivery temporarily delayed" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
