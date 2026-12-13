import { describe, expect, test } from "vitest";
import { classifyInboundMessage } from "../src/inbound-classifier.ts";

describe("bounce temporarily unavailable", () => {
  test("temporarily unavailable mailboxes are soft bounces", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox temporarily unavailable" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
