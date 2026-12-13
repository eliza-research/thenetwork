import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-keep-me-updated", () => {
  test("positive-keep-me-updated", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Keep me updated" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
