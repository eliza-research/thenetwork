import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-lovely", () => {
  test("positive-sounds-lovely", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds lovely" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
