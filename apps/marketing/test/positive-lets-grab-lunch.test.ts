import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-grab-lunch", () => {
  test("positive-lets-grab-lunch", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's grab lunch" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
