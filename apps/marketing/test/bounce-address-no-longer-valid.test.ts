import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-address-no-longer-valid", () => {
  test("bounce-address-no-longer-valid", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Address no longer valid" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
