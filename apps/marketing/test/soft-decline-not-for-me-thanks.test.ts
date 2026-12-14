import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-not-for-me-thanks", () => {
  test("soft-decline-not-for-me-thanks", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Not for me thanks" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
