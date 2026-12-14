import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-mailbox-deactivated", () => {
  test("bounce-mailbox-deactivated", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox deactivated" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
