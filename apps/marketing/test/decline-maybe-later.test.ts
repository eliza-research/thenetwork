import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("decline-maybe-later", () => {
  test("decline-maybe-later", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Maybe later" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
