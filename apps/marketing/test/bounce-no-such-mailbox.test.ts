import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-no-such-mailbox", () => {
  test("bounce-no-such-mailbox", () => {
    expect(classifyInboundMessage({ channel: "email", text: "No such mailbox here" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox not found" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
