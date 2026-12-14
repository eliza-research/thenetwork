import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-fantastic-to-me", () => {
  test("positive-sounds-fantastic-to-me", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds fantastic to me" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
