import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-count-me-out-thanks", () => {
  test("soft-decline-count-me-out-thanks", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Count me out thanks" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
