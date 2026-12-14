import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-recipient-not-found", () => {
  test("bounce-recipient-not-found", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Recipient not found" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
