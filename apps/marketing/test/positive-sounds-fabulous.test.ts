import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-fabulous", () => {
  test("positive-sounds-fabulous", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds fabulous" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
