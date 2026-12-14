import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-do-lunch", () => {
  test("positive-lets-do-lunch", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's do lunch" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
