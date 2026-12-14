import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-perhaps-some-other-time", () => {
  test("soft-decline-perhaps-some-other-time", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Perhaps some other time" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
