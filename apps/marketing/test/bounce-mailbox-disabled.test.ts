import { describe, expect, test } from "vitest";
import { classifyInboundMessage } from "../src/inbound-classifier.ts";

describe("bounce mailbox disabled", () => {
  test("mailbox disabled and user not found are hard bounces", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox disabled" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "User not found" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox unavailable" }).kind).toBe("hard_bounce");
  });
});
