import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-unknown-mailbox", () => {
  test("bounce-unknown-mailbox", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Unknown mailbox" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
