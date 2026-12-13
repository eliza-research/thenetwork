import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isSoftDeclineText } from "../src/inbound-classifier.ts";

describe("soft decline thanks but no", () => {
  test("reversed thanks/no order declines, no-problem does not", () => {
    expect(isSoftDeclineText("thanks, but no")).toBe(true);
    expect(isSoftDeclineText("thank you, but no")).toBe(true);
    expect(classifyInboundMessage({ channel: "sms", text: "thanks, but no" }).kind).toBe("soft_decline");
    expect(isSoftDeclineText("thanks, but no problem")).toBe(false);
  });
});
