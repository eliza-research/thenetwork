import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-maybe-a-later-date", () => {
  test("soft-decline-maybe-a-later-date", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Maybe a later date" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
