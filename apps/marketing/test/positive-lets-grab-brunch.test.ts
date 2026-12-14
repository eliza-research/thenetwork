import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-grab-brunch", () => {
  test("positive-lets-grab-brunch", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's grab brunch" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
