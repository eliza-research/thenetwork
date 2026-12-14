import { describe, expect, test } from "vitest";
import { classifyInboundMessage } from "../src/inbound-classifier.ts";

describe("no-MX bounce notices", () => {
  test("a domain with no MX records reads as a hard bounce", () => {
    expect(classifyInboundMessage({ channel: "email", text: "550 no MX records for example.com" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "MX record not found for example.com" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", from: "sender@example.com", subject: "Delivery failed", text: "Recipient address rejected: domain has no MX" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", from: "sender@example.com", text: "domain has no MX" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", from: "sender@example.com", text: "Name service error for name=example.com type=MX: Host not found" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Our MX records point at Google Workspace." }).kind).not.toBe("hard_bounce");
  });
});
