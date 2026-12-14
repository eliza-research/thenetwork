import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-up-for-coffee", () => {
  test("positive-up-for-coffee", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Up for coffee" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Can we talk" }).kind).toBe("positive");
  });
});
