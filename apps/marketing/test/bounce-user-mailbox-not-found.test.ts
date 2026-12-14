import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-user-mailbox-not-found", () => {
  test("bounce-user-mailbox-not-found", () => {
    expect(classifyInboundMessage({ channel: "email", text: "User mailbox not found" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
