import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-get-lunch", () => {
  test("positive-lets-get-lunch", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's get lunch" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
