import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-mailbox-quota-exceeded", () => {
  test("soft-bounce-mailbox-quota-exceeded", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox quota exceeded" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
