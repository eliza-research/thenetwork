import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-arrange-something", () => {
  test("positive-lets-arrange-something", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's arrange something" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
