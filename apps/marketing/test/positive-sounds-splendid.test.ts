import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-splendid", () => {
  test("positive-sounds-splendid", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds splendid" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
