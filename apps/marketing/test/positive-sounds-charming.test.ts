import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-charming", () => {
  test("positive-sounds-charming", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds charming" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
