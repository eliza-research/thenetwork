import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-server-busy-try-later", () => {
  test("soft-bounce-server-busy-try-later", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Server busy try later" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
