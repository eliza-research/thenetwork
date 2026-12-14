import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-delighted-to-meet", () => {
  test("positive-delighted-to-meet", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Delighted to meet" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Can we talk" }).kind).toBe("positive");
  });
});
