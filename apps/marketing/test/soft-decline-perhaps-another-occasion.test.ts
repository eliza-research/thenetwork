import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-perhaps-another-occasion", () => {
  test("soft-decline-perhaps-another-occasion", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Perhaps another occasion" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
