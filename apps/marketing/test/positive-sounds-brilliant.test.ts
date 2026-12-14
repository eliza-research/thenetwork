import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-brilliant", () => {
  test("positive-sounds-brilliant", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds brilliant" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
