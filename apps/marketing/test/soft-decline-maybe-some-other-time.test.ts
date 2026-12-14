import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-maybe-some-other-time", () => {
  test("soft-decline-maybe-some-other-time", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Maybe some other time" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
