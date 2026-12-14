import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-do-dinner", () => {
  test("positive-lets-do-dinner", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's do dinner" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
