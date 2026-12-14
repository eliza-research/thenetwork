import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-host-temporarily-unreachable", () => {
  test("soft-bounce-host-temporarily-unreachable", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Host temporarily unreachable" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
