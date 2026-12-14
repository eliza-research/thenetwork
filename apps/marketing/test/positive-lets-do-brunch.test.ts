import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-do-brunch", () => {
  test("positive-lets-do-brunch", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's do brunch" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
