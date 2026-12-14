import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-eager-to-meet", () => {
  test("positive-eager-to-meet", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Eager to meet" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Can we talk" }).kind).toBe("positive");
  });
});
