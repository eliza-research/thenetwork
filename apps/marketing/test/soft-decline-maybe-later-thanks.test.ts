import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-maybe-later-thanks", () => {
  test("soft-decline-maybe-later-thanks", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Maybe later thanks" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
