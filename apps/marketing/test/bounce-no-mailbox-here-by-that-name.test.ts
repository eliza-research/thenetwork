import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-no-mailbox-here-by-that-name", () => {
  test("bounce-no-mailbox-here-by-that-name", () => {
    expect(classifyInboundMessage({ channel: "email", text: "No mailbox here by that name" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
