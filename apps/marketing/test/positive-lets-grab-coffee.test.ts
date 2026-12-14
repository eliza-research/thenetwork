import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-grab-coffee", () => {
  test("positive-lets-grab-coffee", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's grab coffee" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
