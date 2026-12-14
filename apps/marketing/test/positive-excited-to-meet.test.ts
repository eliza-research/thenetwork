import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-excited-to-meet", () => {
  test("positive-excited-to-meet", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Excited to meet" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Can we talk" }).kind).toBe("positive");
  });
});
