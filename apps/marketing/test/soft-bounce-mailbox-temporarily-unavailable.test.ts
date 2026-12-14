import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-mailbox-temporarily-unavailable", () => {
  test("soft-bounce-mailbox-temporarily-unavailable", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox temporarily unavailable" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
