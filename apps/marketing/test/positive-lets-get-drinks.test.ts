import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-get-drinks", () => {
  test("positive-lets-get-drinks", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's get drinks" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
