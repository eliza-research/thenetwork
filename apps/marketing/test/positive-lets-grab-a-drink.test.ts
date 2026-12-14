import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-grab-a-drink", () => {
  test("positive-lets-grab-a-drink", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's grab a drink" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
