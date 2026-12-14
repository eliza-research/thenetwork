import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-smtp-timeout", () => {
  test("soft-bounce-smtp-timeout", () => {
    expect(classifyInboundMessage({ channel: "email", text: "SMTP timeout" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
