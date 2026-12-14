import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-temporary-mailbox-error", () => {
  test("soft-bounce-temporary-mailbox-error", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Temporary mailbox error" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
