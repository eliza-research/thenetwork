import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isSoftDeclineText } from "../src/inbound-classifier.ts";

describe("soft decline pass for now", () => {
  test("pass for now and pass this time are soft declines", () => {
    expect(isSoftDeclineText("Pass for now, thanks")).toBe(true);
    expect(isSoftDeclineText("Pass this time")).toBe(true);
    expect(classifyInboundMessage({ channel: "sms", text: "Pass for now" }).kind).toBe("soft_decline");
    expect(isSoftDeclineText("Yes, that works")).toBe(false);
  });
});
