import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-mailbox-disabled", () => {
  test("bounce-mailbox-disabled", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox disabled" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
