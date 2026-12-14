import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-delightful-to-me", () => {
  test("positive-sounds-delightful-to-me", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds delightful to me" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
