import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-grab-dinner", () => {
  test("positive-lets-grab-dinner", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's grab dinner" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
