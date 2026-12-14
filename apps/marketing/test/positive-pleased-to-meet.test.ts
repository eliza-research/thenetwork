import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-pleased-to-meet", () => {
  test("positive-pleased-to-meet", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Pleased to meet" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Can we talk" }).kind).toBe("positive");
  });
});
