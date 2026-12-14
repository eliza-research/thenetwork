import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-maybe-next-time-thanks", () => {
  test("soft-decline-maybe-next-time-thanks", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Maybe next time thanks" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
