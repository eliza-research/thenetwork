import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-recipient-address-unknown", () => {
  test("bounce-recipient-address-unknown", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Recipient address unknown" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
