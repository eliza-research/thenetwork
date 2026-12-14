import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-mailbox-is-busy", () => {
  test("soft-bounce-mailbox-is-busy", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox is busy" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
