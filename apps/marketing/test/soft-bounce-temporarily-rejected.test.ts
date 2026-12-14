import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-temporarily-rejected", () => {
  test("soft-bounce-temporarily-rejected", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Temporarily rejected" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
