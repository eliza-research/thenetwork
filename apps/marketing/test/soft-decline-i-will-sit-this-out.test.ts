import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-i-will-sit-this-out", () => {
  test("soft-decline-i-will-sit-this-out", () => {
    expect(classifyInboundMessage({ channel: "email", text: "I will sit this out" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
