import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-grab-drinks", () => {
  test("positive-lets-grab-drinks", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's grab drinks" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
