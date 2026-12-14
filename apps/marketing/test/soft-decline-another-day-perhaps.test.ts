import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-another-day-perhaps", () => {
  test("soft-decline-another-day-perhaps", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Another day perhaps" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
