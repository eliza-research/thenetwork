import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-get-coffee", () => {
  test("positive-lets-get-coffee", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's get coffee" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
