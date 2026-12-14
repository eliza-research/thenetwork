import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-wonderful", () => {
  test("positive-sounds-wonderful", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds wonderful" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
