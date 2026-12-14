import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-cracking", () => {
  test("positive-sounds-cracking", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds cracking" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
