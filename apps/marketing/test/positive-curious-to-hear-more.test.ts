import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-curious-to-hear-more", () => {
  test("positive-curious-to-hear-more", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Curious to hear more" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Can we talk?" }).kind).toBe("positive");
  });
});
