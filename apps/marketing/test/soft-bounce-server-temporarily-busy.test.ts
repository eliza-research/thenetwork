import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-server-temporarily-busy", () => {
  test("soft-bounce-server-temporarily-busy", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Server temporarily busy" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
