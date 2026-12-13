import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-try-again-in-an-hour", () => {
  test("soft-bounce-try-again-in-an-hour", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Please try again in an hour" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
