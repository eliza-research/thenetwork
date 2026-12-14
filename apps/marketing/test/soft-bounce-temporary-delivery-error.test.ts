import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-temporary-delivery-error", () => {
  test("soft-bounce-temporary-delivery-error", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Temporary delivery error" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
