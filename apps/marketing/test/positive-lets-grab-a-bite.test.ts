import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-grab-a-bite", () => {
  test("positive-lets-grab-a-bite", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's grab a bite" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
