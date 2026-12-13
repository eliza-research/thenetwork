import { describe, expect, test } from "vitest";
import { classifyInboundMessage } from "../src/inbound-classifier.ts";

describe("classifyInboundMessage mailbox is full", () => {
  test("mailbox-is-full subject is a soft bounce", () => {
    expect(classifyInboundMessage({ channel: "email", subject: "Mailbox is full", text: "Your message could not be delivered." }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", subject: "Mailbox full", text: "" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", subject: "Hello", text: "sounds great" }).kind).toBe("positive");
  });
});
