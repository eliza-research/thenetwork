import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-welcome", () => {
  test("positive-sounds-welcome", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds welcome" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
