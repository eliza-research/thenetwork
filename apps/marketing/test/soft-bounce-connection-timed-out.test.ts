import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-connection-timed-out", () => {
  test("soft-bounce-connection-timed-out", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Connection timed out" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
