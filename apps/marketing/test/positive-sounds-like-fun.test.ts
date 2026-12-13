import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-like-fun", () => {
  test("positive-sounds-like-fun", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds like fun" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
