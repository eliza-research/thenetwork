import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-too-many-connections", () => {
  test("soft-bounce-too-many-connections", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Too many connections" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
