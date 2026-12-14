import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-address-not-recognised", () => {
  test("bounce-address-not-recognised", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Address not recognised" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
