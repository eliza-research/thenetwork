import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-not-at-the-moment", () => {
  test("soft-decline-not-at-the-moment", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Not at the moment" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
