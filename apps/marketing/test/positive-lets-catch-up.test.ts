import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-catch-up", () => {
  test("positive-lets-catch-up", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's catch up" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
