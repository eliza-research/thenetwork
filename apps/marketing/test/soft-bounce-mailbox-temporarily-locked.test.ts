import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-mailbox-temporarily-locked", () => {
  test("soft-bounce-mailbox-temporarily-locked", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox temporarily locked" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
