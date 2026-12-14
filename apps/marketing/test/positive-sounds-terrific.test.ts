import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-terrific", () => {
  test("positive-sounds-terrific", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds terrific" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
