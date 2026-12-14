import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-address-disabled", () => {
  test("bounce-address-disabled", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Address disabled" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
