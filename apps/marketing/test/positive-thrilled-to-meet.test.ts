import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-thrilled-to-meet", () => {
  test("positive-thrilled-to-meet", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Thrilled to meet" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Can we talk" }).kind).toBe("positive");
  });
});
