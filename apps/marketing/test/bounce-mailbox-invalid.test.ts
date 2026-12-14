import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-mailbox-invalid", () => {
  test("bounce-mailbox-invalid", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox invalid" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
