import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-loop-me-in", () => {
  test("positive-loop-me-in", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Loop me in" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
