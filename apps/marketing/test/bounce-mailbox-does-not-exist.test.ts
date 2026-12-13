import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-mailbox-does-not-exist", () => {
  test("bounce-mailbox-does-not-exist", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox does not exist" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
