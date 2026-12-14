import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-fantastic", () => {
  test("positive-sounds-fantastic", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds fantastic" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
