import { describe, expect, test } from "vitest";
import { classifyInboundMessage } from "../src/inbound-classifier.ts";

describe("bounce quota exceeded", () => {
  test("quota-exceeded and at-capacity mailboxes are soft bounces", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Quota exceeded" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox is at capacity" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
