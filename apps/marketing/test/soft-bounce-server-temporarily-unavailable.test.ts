import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-server-temporarily-unavailable", () => {
  test("soft-bounce-server-temporarily-unavailable", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Server temporarily unavailable" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
