import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-grab-a-coffee", () => {
  test("positive-lets-grab-a-coffee", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's grab a coffee" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
