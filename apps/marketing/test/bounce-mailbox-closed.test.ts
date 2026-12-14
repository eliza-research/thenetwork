import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-mailbox-closed", () => {
  test("bounce-mailbox-closed", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox closed" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
