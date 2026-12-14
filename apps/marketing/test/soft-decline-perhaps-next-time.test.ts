import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-perhaps-next-time", () => {
  test("soft-decline-perhaps-next-time", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Perhaps next time" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
