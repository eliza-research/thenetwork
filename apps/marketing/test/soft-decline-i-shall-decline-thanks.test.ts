import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-i-shall-decline-thanks", () => {
  test("soft-decline-i-shall-decline-thanks", () => {
    expect(classifyInboundMessage({ channel: "email", text: "I shall decline thanks" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
