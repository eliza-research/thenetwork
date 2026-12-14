import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-hang-out", () => {
  test("positive-lets-hang-out", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's hang out" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
