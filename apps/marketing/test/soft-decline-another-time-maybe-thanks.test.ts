import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-another-time-maybe-thanks", () => {
  test("soft-decline-another-time-maybe-thanks", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Another time maybe thanks" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
