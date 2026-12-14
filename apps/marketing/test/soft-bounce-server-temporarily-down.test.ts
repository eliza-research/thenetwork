import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-server-temporarily-down", () => {
  test("soft-bounce-server-temporarily-down", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Server temporarily down" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
