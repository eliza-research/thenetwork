import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-another-time-perhaps", () => {
  test("soft-decline-another-time-perhaps", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Another time perhaps" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
