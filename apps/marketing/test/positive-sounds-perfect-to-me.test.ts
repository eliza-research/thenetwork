import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-perfect-to-me", () => {
  test("positive-sounds-perfect-to-me", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds perfect to me" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
