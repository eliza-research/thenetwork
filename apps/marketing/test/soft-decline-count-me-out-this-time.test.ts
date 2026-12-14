import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-count-me-out-this-time", () => {
  test("soft-decline-count-me-out-this-time", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Count me out this time" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
