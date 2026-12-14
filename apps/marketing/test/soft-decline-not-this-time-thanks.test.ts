import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-not-this-time-thanks", () => {
  test("soft-decline-not-this-time-thanks", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Not this time thanks" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
