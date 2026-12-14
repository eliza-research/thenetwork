import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-maybe-another-occasion", () => {
  test("soft-decline-maybe-another-occasion", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Maybe another occasion" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
