import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft decline give it a miss", () => {
  test("soft decline give it a miss", () => {
    expect(classifyInboundMessage({ channel: "sms", text: "I'll give it a miss" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "sms", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
