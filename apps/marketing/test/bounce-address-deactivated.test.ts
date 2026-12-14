import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-address-deactivated", () => {
  test("bounce-address-deactivated", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Address deactivated" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
