import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-not-for-now-thanks", () => {
  test("soft-decline-not-for-now-thanks", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Not for now thanks" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
