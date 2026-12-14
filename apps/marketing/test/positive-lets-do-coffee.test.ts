import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-do-coffee", () => {
  test("positive-lets-do-coffee", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's do coffee" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
