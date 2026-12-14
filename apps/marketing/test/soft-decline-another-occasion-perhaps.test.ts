import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-another-occasion-perhaps", () => {
  test("soft-decline-another-occasion-perhaps", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Another occasion perhaps" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
