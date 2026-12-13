import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive sounds like a plan", () => {
  test("positive sounds like a plan", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds like a plan" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
