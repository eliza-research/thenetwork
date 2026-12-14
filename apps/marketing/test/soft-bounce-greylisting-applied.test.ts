import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-greylisting-applied", () => {
  test("soft-bounce-greylisting-applied", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Greylisting applied" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
