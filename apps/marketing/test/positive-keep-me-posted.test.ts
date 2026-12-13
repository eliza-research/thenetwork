import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-keep-me-posted", () => {
  test("positive-keep-me-posted", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Keep me posted" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
