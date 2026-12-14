import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-delightful", () => {
  test("positive-sounds-delightful", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds delightful" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
