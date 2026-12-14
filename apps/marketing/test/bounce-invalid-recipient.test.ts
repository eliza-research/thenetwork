import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-invalid-recipient", () => {
  test("bounce-invalid-recipient", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Invalid recipient" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
