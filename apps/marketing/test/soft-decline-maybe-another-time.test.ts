import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-maybe-another-time", () => {
  test("soft-decline-maybe-another-time", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Maybe another time" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
