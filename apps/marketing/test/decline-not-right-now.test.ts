import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("decline-not-right-now", () => {
  test("decline-not-right-now", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Not right now" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
