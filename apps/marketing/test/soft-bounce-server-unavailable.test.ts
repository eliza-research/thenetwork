import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-server-unavailable", () => {
  test("soft-bounce-server-unavailable", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Server unavailable" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
