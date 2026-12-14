import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-greylisting-in-effect", () => {
  test("soft-bounce-greylisting-in-effect", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Greylisting in effect" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox full" }).kind).toBe("soft_bounce");
  });
});
