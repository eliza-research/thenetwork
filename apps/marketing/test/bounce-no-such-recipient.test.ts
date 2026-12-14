import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-no-such-recipient", () => {
  test("bounce-no-such-recipient", () => {
    expect(classifyInboundMessage({ channel: "email", text: "No such recipient" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
