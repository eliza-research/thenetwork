import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-grab-supper", () => {
  test("positive-lets-grab-supper", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's grab supper" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
