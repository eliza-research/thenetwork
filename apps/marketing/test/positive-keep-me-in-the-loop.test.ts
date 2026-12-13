import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-keep-me-in-the-loop", () => {
  test("positive-keep-me-in-the-loop", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Keep me in the loop" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Tell me more" }).kind).toBe("positive");
  });
});
