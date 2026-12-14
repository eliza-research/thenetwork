import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-bad-address", () => {
  test("bounce-bad-address", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Bad address" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
