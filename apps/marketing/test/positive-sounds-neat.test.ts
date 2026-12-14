import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-neat", () => {
  test("positive-sounds-neat", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds neat" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
