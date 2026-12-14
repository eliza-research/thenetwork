import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-connection-refused-temporarily", () => {
  test("soft-bounce-connection-refused-temporarily", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Connection refused temporarily" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
