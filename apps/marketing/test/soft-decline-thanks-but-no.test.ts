import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-thanks-but-no", () => {
  test("soft-decline-thanks-but-no", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Thanks but no" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
