import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isSoftDeclineText } from "../src/inbound-classifier.ts";

describe("soft decline maybe another time", () => {
  test("maybe another time is a soft decline", () => {
    expect(isSoftDeclineText("Maybe another time")).toBe(true);
    expect(isSoftDeclineText("Another time, maybe")).toBe(true);
    expect(classifyInboundMessage({ channel: "sms", text: "Maybe another time" }).kind).toBe("soft_decline");
    expect(isSoftDeclineText("Yes, that works")).toBe(false);
  });
});
