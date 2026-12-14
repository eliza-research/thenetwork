import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-enchanting", () => {
  test("positive-sounds-enchanting", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds enchanting" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
