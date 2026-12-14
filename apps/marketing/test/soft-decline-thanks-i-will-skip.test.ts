import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-thanks-i-will-skip", () => {
  test("soft-decline-thanks-i-will-skip", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Thanks I will skip" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
