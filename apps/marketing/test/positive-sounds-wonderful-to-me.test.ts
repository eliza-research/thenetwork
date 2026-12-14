import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-wonderful-to-me", () => {
  test("positive-sounds-wonderful-to-me", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds wonderful to me" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
